//! Pigeonhole: one contract, a deposit address for every invoice.
//!
//! Each invoice id is also the 64-bit id of a muxed contract address (`W...`,
//! CAP-84). A plain token transfer to that address lands in this contract's
//! single balance, and the id is reported in the token's `transfer` event.
//!
//! A token transfer does not call the recipient, so this contract cannot see
//! the id by itself. Invoices are credited in one of two ways:
//!
//! * [`Pigeonhole::pay`]: the payer calls this contract, which moves the tokens
//!   and credits the invoice atomically. No trust in anyone is needed.
//! * [`Pigeonhole::settle`]: after a plain transfer, the operator attributes it
//!   to an invoice, citing the transfer's transaction. The contract refuses to
//!   credit the same transfer twice or to credit more than it actually holds.
//!
//! Invariant, per token: `balance(contract) >= credited`.
//!
//! The operator key lives on a server, so it can never move funds. Every
//! outgoing transfer needs the owner.
#![no_std]

use soroban_sdk::{
    contract, contracterror, contractevent, contractimpl, contracttype, panic_with_error,
    token::TokenClient, Address, BytesN, Env, String,
};

/// Longest accepted invoice reference, in bytes.
pub const MAX_REFERENCE_LEN: u32 = 64;

/// Recorded in place of an invoice id for transfers that were sent back.
/// Invoice ids start at 1.
pub const RETURNED: u64 = 0;

const DAY_IN_LEDGERS: u32 = 17_280;
const TTL_EXTEND_TO: u32 = 90 * DAY_IN_LEDGERS;
const TTL_THRESHOLD: u32 = 60 * DAY_IN_LEDGERS;

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum Error {
    InvoiceNotFound = 1,
    InvalidAmount = 2,
    InvalidReference = 3,
    InvoiceCancelled = 4,
    /// Money has been received, so the invoice can only be refunded.
    InvoiceHasPayments = 5,
    /// This transfer has already been credited or returned.
    AlreadySettled = 6,
    /// Crediting this would exceed the tokens the contract really holds.
    ExceedsUnallocated = 7,
    /// The withdrawal or refund is larger than the credited funds.
    InsufficientFunds = 8,
    /// The refund is larger than what this invoice received.
    ExceedsPaid = 9,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Invoice {
    pub token: Address,
    pub amount: i128,
    /// Total ever received, before refunds.
    pub paid: i128,
    pub refunded: i128,
    pub cancelled: bool,
    /// Public on-chain label such as "INV-1042". Never put personal data here.
    pub reference: String,
}

/// Identifies one `transfer` event on the ledger.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Receipt {
    pub tx_hash: BytesN<32>,
    pub event_index: u32,
}

#[contracttype]
#[derive(Clone)]
enum DataKey {
    Owner,
    Operator,
    NextId,
    Invoice(u64),
    /// Transfer already handled, mapped to the invoice it was credited to, or
    /// to [`RETURNED`].
    Settled(Receipt),
    /// Per token: funds credited to invoices and not yet paid out.
    Credited(Address),
}

#[contractevent]
pub struct InvoiceCreated {
    #[topic]
    pub id: u64,
    pub token: Address,
    pub amount: i128,
    pub reference: String,
}

#[contractevent]
pub struct InvoiceCancelled {
    #[topic]
    pub id: u64,
}

/// An invoice was credited. `receipt` is `None` for direct [`Pigeonhole::pay`]
/// calls, where this event and the transfer share a transaction.
#[contractevent]
pub struct InvoiceCredited {
    #[topic]
    pub id: u64,
    pub amount: i128,
    pub paid: i128,
    pub receipt: Option<Receipt>,
}

#[contractevent]
pub struct Refunded {
    #[topic]
    pub id: u64,
    pub to: Address,
    pub amount: i128,
}

#[contractevent]
pub struct Withdrawn {
    #[topic]
    pub token: Address,
    pub to: Address,
    pub amount: i128,
}

#[contractevent]
pub struct TransferReturned {
    #[topic]
    pub token: Address,
    pub to: Address,
    pub amount: i128,
    pub receipt: Receipt,
}

#[contract]
pub struct Pigeonhole;

#[contractimpl]
impl Pigeonhole {
    pub fn __constructor(env: Env, owner: Address, operator: Address) {
        let store = env.storage().instance();
        store.set(&DataKey::Owner, &owner);
        store.set(&DataKey::Operator, &operator);
        store.set(&DataKey::NextId, &1u64);
    }

    // ---- Operator: bookkeeping only, never moves funds ----

    /// Opens an invoice and returns its id, which is also its deposit id.
    pub fn create_invoice(env: Env, token: Address, amount: i128, reference: String) -> u64 {
        operator(&env).require_auth();
        require_positive(&env, amount);
        if reference.is_empty() || reference.len() > MAX_REFERENCE_LEN {
            panic_with_error!(&env, Error::InvalidReference);
        }

        let store = env.storage().instance();
        let id: u64 = store.get(&DataKey::NextId).unwrap();
        store.set(&DataKey::NextId, &(id + 1));
        extend_instance(&env);

        let invoice = Invoice {
            token: token.clone(),
            amount,
            paid: 0,
            refunded: 0,
            cancelled: false,
            reference: reference.clone(),
        };
        save_invoice(&env, id, &invoice);
        InvoiceCreated {
            id,
            token,
            amount,
            reference,
        }
        .publish(&env);
        id
    }

    /// Cancels an invoice that has not received any money.
    pub fn cancel_invoice(env: Env, id: u64) {
        operator(&env).require_auth();
        let mut invoice = load_invoice(&env, id);
        if invoice.cancelled {
            panic_with_error!(&env, Error::InvoiceCancelled);
        }
        if invoice.paid > 0 {
            panic_with_error!(&env, Error::InvoiceHasPayments);
        }
        invoice.cancelled = true;
        save_invoice(&env, id, &invoice);
        InvoiceCancelled { id }.publish(&env);
    }

    /// Credits a plain transfer that has already arrived to an invoice.
    ///
    /// Each `receipt` is accepted once, and the amount must be covered by
    /// tokens the contract holds that are not credited to any invoice yet.
    pub fn settle(env: Env, id: u64, amount: i128, receipt: Receipt) {
        operator(&env).require_auth();
        require_positive(&env, amount);

        use_receipt(&env, &receipt, id);
        credit(&env, id, amount, Some(receipt));
    }

    // ---- Payer ----

    /// Pays an invoice directly: transfer and credit happen atomically.
    pub fn pay(env: Env, from: Address, id: u64, amount: i128) {
        from.require_auth();
        require_positive(&env, amount);
        let token = load_invoice(&env, id).token;
        TokenClient::new(&env, &token).transfer(&from, env.current_contract_address(), &amount);
        credit(&env, id, amount, None);
    }

    // ---- Owner: the only role that can move funds ----

    /// Sends credited funds to `to`.
    pub fn withdraw(env: Env, token: Address, to: Address, amount: i128) {
        owner(&env).require_auth();
        require_positive(&env, amount);
        debit(&env, &token, amount);
        send(&env, &token, &to, amount);
        Withdrawn { token, to, amount }.publish(&env);
    }

    /// Returns some or all of what an invoice received.
    pub fn refund(env: Env, id: u64, to: Address, amount: i128) {
        owner(&env).require_auth();
        require_positive(&env, amount);
        let mut invoice = load_invoice(&env, id);
        if amount > invoice.paid - invoice.refunded {
            panic_with_error!(&env, Error::ExceedsPaid);
        }
        invoice.refunded += amount;
        save_invoice(&env, id, &invoice);
        debit(&env, &invoice.token, amount);
        send(&env, &invoice.token, &to, amount);
        Refunded { id, to, amount }.publish(&env);
    }

    /// Sends back a transfer that was never credited, for example one sent to
    /// the bare contract address or to an unknown id. Uses up its `receipt`, so
    /// it cannot be credited to an invoice afterwards.
    pub fn return_transfer(env: Env, token: Address, to: Address, amount: i128, receipt: Receipt) {
        owner(&env).require_auth();
        require_positive(&env, amount);
        use_receipt(&env, &receipt, RETURNED);
        if amount > unallocated(&env, &token) {
            panic_with_error!(&env, Error::ExceedsUnallocated);
        }
        send(&env, &token, &to, amount);
        TransferReturned {
            token,
            to,
            amount,
            receipt,
        }
        .publish(&env);
    }

    /// Replaces the operator, for example after its server key leaks.
    pub fn set_operator(env: Env, operator: Address) {
        owner(&env).require_auth();
        env.storage().instance().set(&DataKey::Operator, &operator);
        extend_instance(&env);
    }

    // ---- Views ----

    pub fn invoice(env: Env, id: u64) -> Option<Invoice> {
        env.storage().persistent().get(&DataKey::Invoice(id))
    }

    /// Number of invoices created. Ids run from 1 to this value.
    pub fn invoice_count(env: Env) -> u64 {
        let next: u64 = env.storage().instance().get(&DataKey::NextId).unwrap();
        next - 1
    }

    /// The invoice a transfer was credited to, [`RETURNED`] if it was sent back,
    /// or `None` if it has not been handled.
    pub fn settled_to(env: Env, receipt: Receipt) -> Option<u64> {
        env.storage().persistent().get(&DataKey::Settled(receipt))
    }

    /// Funds credited to invoices and available to withdraw or refund.
    pub fn credited(env: Env, token: Address) -> i128 {
        credited(&env, &token)
    }

    /// Tokens held but not credited to any invoice.
    pub fn unallocated(env: Env, token: Address) -> i128 {
        unallocated(&env, &token)
    }

    pub fn owner(env: Env) -> Address {
        owner(&env)
    }

    pub fn operator(env: Env) -> Address {
        operator(&env)
    }
}

fn owner(env: &Env) -> Address {
    env.storage().instance().get(&DataKey::Owner).unwrap()
}

fn operator(env: &Env) -> Address {
    env.storage().instance().get(&DataKey::Operator).unwrap()
}

fn require_positive(env: &Env, amount: i128) {
    if amount <= 0 {
        panic_with_error!(env, Error::InvalidAmount);
    }
}

fn load_invoice(env: &Env, id: u64) -> Invoice {
    env.storage()
        .persistent()
        .get(&DataKey::Invoice(id))
        .unwrap_or_else(|| panic_with_error!(env, Error::InvoiceNotFound))
}

fn save_invoice(env: &Env, id: u64, invoice: &Invoice) {
    let key = DataKey::Invoice(id);
    env.storage().persistent().set(&key, invoice);
    extend(env, &key);
}

fn credited(env: &Env, token: &Address) -> i128 {
    env.storage()
        .persistent()
        .get(&DataKey::Credited(token.clone()))
        .unwrap_or(0)
}

fn set_credited(env: &Env, token: &Address, amount: i128) {
    let key = DataKey::Credited(token.clone());
    env.storage().persistent().set(&key, &amount);
    extend(env, &key);
    extend_instance(env);
}

fn unallocated(env: &Env, token: &Address) -> i128 {
    TokenClient::new(env, token).balance(&env.current_contract_address()) - credited(env, token)
}

/// Credits an invoice with tokens the contract already holds. Over-payments
/// are recorded in full, so the owner can see and refund them.
fn credit(env: &Env, id: u64, amount: i128, receipt: Option<Receipt>) {
    let mut invoice = load_invoice(env, id);
    if invoice.cancelled {
        panic_with_error!(env, Error::InvoiceCancelled);
    }
    if amount > unallocated(env, &invoice.token) {
        panic_with_error!(env, Error::ExceedsUnallocated);
    }
    set_credited(env, &invoice.token, credited(env, &invoice.token) + amount);
    invoice.paid += amount;
    save_invoice(env, id, &invoice);
    InvoiceCredited {
        id,
        amount,
        paid: invoice.paid,
        receipt,
    }
    .publish(env);
}

/// Records what happened to a transfer. Each one can be handled only once.
fn use_receipt(env: &Env, receipt: &Receipt, outcome: u64) {
    let key = DataKey::Settled(receipt.clone());
    if env.storage().persistent().has(&key) {
        panic_with_error!(env, Error::AlreadySettled);
    }
    env.storage().persistent().set(&key, &outcome);
    extend(env, &key);
}

fn debit(env: &Env, token: &Address, amount: i128) {
    let available = credited(env, token);
    if amount > available {
        panic_with_error!(env, Error::InsufficientFunds);
    }
    set_credited(env, token, available - amount);
}

fn send(env: &Env, token: &Address, to: &Address, amount: i128) {
    TokenClient::new(env, token).transfer(&env.current_contract_address(), to, &amount);
}

fn extend(env: &Env, key: &DataKey) {
    env.storage()
        .persistent()
        .extend_ttl(key, TTL_THRESHOLD, TTL_EXTEND_TO);
}

fn extend_instance(env: &Env) {
    env.storage()
        .instance()
        .extend_ttl(TTL_THRESHOLD, TTL_EXTEND_TO);
}

#[cfg(test)]
mod test;
