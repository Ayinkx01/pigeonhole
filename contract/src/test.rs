extern crate std;

use super::*;
use soroban_sdk::{
    testutils::{Address as _, Events as _, MuxedAddress as _},
    token::StellarAssetClient,
    Event, IntoVal, MuxedAddress,
};

struct Setup {
    env: Env,
    client: PigeonholeClient<'static>,
    token: TokenClient<'static>,
    owner: Address,
    operator: Address,
    payer: Address,
}

const START: i128 = 1_000;

fn setup() -> Setup {
    let env = Env::default();
    env.mock_all_auths();
    let owner = Address::generate(&env);
    let operator = Address::generate(&env);
    let payer = Address::generate(&env);
    let issuer = Address::generate(&env);
    let token_id = env.register_stellar_asset_contract_v2(issuer).address();
    StellarAssetClient::new(&env, &token_id).mint(&payer, &START);
    let id = env.register(Pigeonhole, (&owner, &operator));
    Setup {
        client: PigeonholeClient::new(&env, &id),
        token: TokenClient::new(&env, &token_id),
        env,
        owner,
        operator,
        payer,
    }
}

impl Setup {
    fn invoice(&self, amount: i128) -> u64 {
        let reference = String::from_str(&self.env, "INV-1");
        self.client
            .create_invoice(&self.token.address, &amount, &reference)
    }

    fn receipt(&self, n: u8) -> Receipt {
        Receipt {
            tx_hash: BytesN::from_array(&self.env, &[n; 32]),
            event_index: 0,
        }
    }

    /// A plain transfer to the invoice's `W...` address.
    fn deposit(&self, id: u64, amount: i128) {
        let to = MuxedAddress::new(self.client.address.clone(), id);
        self.token.transfer(&self.payer, &to, &amount);
    }

    fn assert_solvent(&self) {
        let held = self.token.balance(&self.client.address);
        assert!(held >= self.client.credited(&self.token.address));
    }
}

#[test]
fn ids_are_sequential_from_one() {
    let s = setup();
    assert_eq!(s.client.invoice_count(), 0);
    assert_eq!((s.invoice(5), s.invoice(5)), (1, 2));
    assert_eq!(s.client.invoice_count(), 2);
    assert_eq!(s.client.invoice(&3), None);
}

#[test]
fn deposit_address_is_a_w_strkey_and_emits_the_id() {
    let s = setup();
    let id = s.invoice(100);
    let to = MuxedAddress::new(s.client.address.clone(), id);
    let mut strkey = [0u8; 69];
    to.to_strkey().copy_into_slice(&mut strkey);
    assert_eq!(strkey[0], b'W');

    s.deposit(id, 100);
    let events = std::format!("{:?}", s.env.events().all());
    assert!(events.contains("to_muxed_id"));
    // The transfer alone does not credit anything.
    assert_eq!(s.client.unallocated(&s.token.address), 100);
    assert_eq!(s.client.invoice(&id).unwrap().paid, 0);
}

#[test]
fn settle_credits_a_deposit_once() {
    let s = setup();
    let id = s.invoice(100);
    s.deposit(id, 100);
    let receipt = s.receipt(1);
    s.client.settle(&id, &100, &receipt);
    let expected = InvoiceCredited {
        id,
        amount: 100,
        paid: 100,
        receipt: Some(receipt.clone()),
    };
    assert_eq!(
        s.env.events().all(),
        std::vec![expected.to_xdr(&s.env, &s.client.address)]
    );

    assert_eq!(s.client.invoice(&id).unwrap().paid, 100);
    assert_eq!(s.client.settled_to(&receipt), Some(id));
    assert_eq!(s.client.credited(&s.token.address), 100);
    assert_eq!(s.client.unallocated(&s.token.address), 0);

    // Even with spare tokens available, the same transfer is refused.
    s.deposit(id, 100);
    assert_eq!(
        s.client.try_settle(&id, &100, &receipt),
        Err(Ok(Error::AlreadySettled.into()))
    );
    s.assert_solvent();
}

#[test]
fn settle_cannot_credit_money_that_never_arrived() {
    let s = setup();
    let id = s.invoice(100);
    s.deposit(id, 40);
    assert_eq!(
        s.client.try_settle(&id, &41, &s.receipt(1)),
        Err(Ok(Error::ExceedsUnallocated.into()))
    );
    // The failed call did not burn the receipt.
    s.client.settle(&id, &40, &s.receipt(1));
    assert_eq!(
        s.client.try_settle(&id, &1, &s.receipt(2)),
        Err(Ok(Error::ExceedsUnallocated.into()))
    );
}

#[test]
fn two_transfers_in_one_transaction_are_distinct() {
    let s = setup();
    let id = s.invoice(100);
    s.deposit(id, 30);
    s.deposit(id, 70);
    let first = s.receipt(1);
    let second = Receipt {
        event_index: 1,
        ..first.clone()
    };
    s.client.settle(&id, &30, &first);
    s.client.settle(&id, &70, &second);
    assert_eq!(s.client.invoice(&id).unwrap().paid, 100);
}

#[test]
fn pay_is_atomic_and_needs_only_the_payer() {
    let s = setup();
    let id = s.invoice(100);
    s.client.pay(&s.payer, &id, &60);
    let auths = s.env.auths();
    assert_eq!(auths.len(), 1);
    assert_eq!(auths[0].0, s.payer);
    s.client.pay(&s.payer, &id, &60);
    // Overpayment is recorded in full.
    assert_eq!(s.client.invoice(&id).unwrap().paid, 120);
    assert_eq!(s.client.credited(&s.token.address), 120);
    s.assert_solvent();
}

#[test]
fn withdraw_is_limited_to_credited_funds() {
    let s = setup();
    let id = s.invoice(100);
    s.client.pay(&s.payer, &id, &100);
    s.deposit(99, 50); // unknown id, stays unallocated
    let to = Address::generate(&s.env);
    assert_eq!(
        s.client.try_withdraw(&s.token.address, &to, &101),
        Err(Ok(Error::InsufficientFunds.into()))
    );
    s.client.withdraw(&s.token.address, &to, &100);
    assert_eq!(s.token.balance(&to), 100);
    assert_eq!(s.client.credited(&s.token.address), 0);
    assert_eq!(s.client.unallocated(&s.token.address), 50);
}

#[test]
fn refund_is_limited_to_what_the_invoice_received() {
    let s = setup();
    let (a, b) = (s.invoice(100), s.invoice(100));
    s.client.pay(&s.payer, &a, &100);
    s.client.pay(&s.payer, &b, &100);
    s.client.refund(&a, &s.payer, &70);
    assert_eq!(
        s.client.try_refund(&a, &s.payer, &31),
        Err(Ok(Error::ExceedsPaid.into()))
    );
    s.client.refund(&a, &s.payer, &30);
    assert_eq!(s.client.invoice(&a).unwrap().refunded, 100);
    assert_eq!(s.client.credited(&s.token.address), 100);

    // Once withdrawn, the money is no longer there to refund.
    s.client.withdraw(&s.token.address, &s.owner, &100);
    assert_eq!(
        s.client.try_refund(&b, &s.payer, &1),
        Err(Ok(Error::InsufficientFunds.into()))
    );
}

#[test]
fn a_stray_transfer_can_be_returned_once() {
    let s = setup();
    let id = s.invoice(100);
    let t = &s.token.address;
    s.client.pay(&s.payer, &id, &100);
    s.token.transfer(&s.payer, &s.client.address, &25);
    let receipt = s.receipt(1);
    assert_eq!(
        s.client.try_return_transfer(t, &s.payer, &26, &receipt),
        Err(Ok(Error::ExceedsUnallocated.into()))
    );
    s.client.return_transfer(t, &s.payer, &25, &receipt);
    assert_eq!(s.token.balance(&s.payer), START - 100);
    assert_eq!(s.client.credited(t), 100);
    assert_eq!(s.client.settled_to(&receipt), Some(RETURNED));

    // Someone else's stray money must not be used to credit or return it again.
    s.token.transfer(&s.payer, &s.client.address, &25);
    let used = Error::AlreadySettled;
    assert_eq!(
        s.client.try_settle(&id, &25, &receipt),
        Err(Ok(used.into()))
    );
    assert_eq!(
        s.client.try_return_transfer(t, &s.payer, &25, &receipt),
        Err(Ok(used.into()))
    );
}

#[test]
fn a_credited_transfer_cannot_be_returned() {
    let s = setup();
    let id = s.invoice(100);
    s.deposit(id, 50);
    s.client.settle(&id, &50, &s.receipt(1));
    s.deposit(id, 50);
    assert_eq!(
        s.client
            .try_return_transfer(&s.token.address, &s.payer, &50, &s.receipt(1)),
        Err(Ok(Error::AlreadySettled.into()))
    );
}

#[test]
fn tokens_are_accounted_separately() {
    let s = setup();
    let other = s
        .env
        .register_stellar_asset_contract_v2(Address::generate(&s.env))
        .address();
    let other_invoice = s
        .client
        .create_invoice(&other, &10, &String::from_str(&s.env, "OTHER"));
    s.deposit(other_invoice, 10); // right id, wrong token
    assert_eq!(
        s.client.try_settle(&other_invoice, &10, &s.receipt(1)),
        Err(Ok(Error::ExceedsUnallocated.into()))
    );
}

#[test]
fn cancelled_invoices_take_no_money() {
    let s = setup();
    let id = s.invoice(100);
    s.client.cancel_invoice(&id);
    let cancelled = Err(Ok(Error::InvoiceCancelled.into()));
    assert_eq!(s.client.try_pay(&s.payer, &id, &1), cancelled);
    assert_eq!(s.token.balance(&s.payer), START);
    s.deposit(id, 1);
    assert_eq!(
        s.client.try_settle(&id, &1, &s.receipt(1)),
        Err(Ok(Error::InvoiceCancelled.into()))
    );

    let paid = s.invoice(100);
    s.client.pay(&s.payer, &paid, &1);
    assert_eq!(
        s.client.try_cancel_invoice(&paid),
        Err(Ok(Error::InvoiceHasPayments.into()))
    );
}

#[test]
fn bad_input_is_rejected() {
    let s = setup();
    let r = String::from_str(&s.env, "R");
    let t = &s.token.address;
    assert_eq!(
        s.client.try_create_invoice(t, &0, &r),
        Err(Ok(Error::InvalidAmount.into()))
    );
    for text in ["", &"x".repeat(MAX_REFERENCE_LEN as usize + 1)] {
        assert_eq!(
            s.client
                .try_create_invoice(t, &1, &String::from_str(&s.env, text)),
            Err(Ok(Error::InvalidReference.into()))
        );
    }
    let id = s.invoice(1);
    assert_eq!(
        s.client.try_pay(&s.payer, &id, &-1),
        Err(Ok(Error::InvalidAmount.into()))
    );
    assert_eq!(
        s.client.try_pay(&s.payer, &77, &1),
        Err(Ok(Error::InvoiceNotFound.into()))
    );
}

/// Every privileged call, checked for the exact signer it demands.
#[test]
fn each_call_requires_the_right_role() {
    let s = setup();
    let t = &s.token.address;
    let signer = || s.env.auths()[0].0.clone();

    let id = s.invoice(100);
    assert_eq!(signer(), s.operator);
    s.deposit(id, 100);
    s.client.settle(&id, &100, &s.receipt(1));
    assert_eq!(signer(), s.operator);
    let spare = s.invoice(1);
    s.client.cancel_invoice(&spare);
    assert_eq!(signer(), s.operator);

    s.client.withdraw(t, &s.owner, &10);
    assert_eq!(signer(), s.owner);
    s.client.refund(&id, &s.payer, &10);
    assert_eq!(signer(), s.owner);
    s.deposit(id, 5);
    s.client.return_transfer(t, &s.payer, &5, &s.receipt(2));
    assert_eq!(signer(), s.owner);
    let next = Address::generate(&s.env);
    s.client.set_operator(&next);
    assert_eq!(signer(), s.owner);
    s.invoice(1);
    assert_eq!(signer(), next);
}

#[test]
fn operator_cannot_move_funds() {
    use soroban_sdk::testutils::{MockAuth, MockAuthInvoke};
    let s = setup();
    let id = s.invoice(100);
    s.client.pay(&s.payer, &id, &100);
    let args = (&s.token.address, &s.operator, 100i128).into_val(&s.env);
    let result = s
        .client
        .mock_auths(&[MockAuth {
            address: &s.operator,
            invoke: &MockAuthInvoke {
                contract: &s.client.address,
                fn_name: "withdraw",
                args,
                sub_invokes: &[],
            },
        }])
        .try_withdraw(&s.token.address, &s.operator, &100);
    assert!(result.is_err());
    assert_eq!(s.token.balance(&s.client.address), 100);
}
