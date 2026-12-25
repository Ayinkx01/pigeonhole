/**
 * Owner commands. These move money, so they run here with the owner key and
 * never through the web server, which does not have it.
 */
import { Keypair } from '@stellar/stellar-sdk';
import { arg, invoke, view } from './chain.ts';
import { FILES, requireData, type Deployment } from './config.ts';
import { formatAmount, parseAmount } from './money.ts';

const USAGE = `Usage:
  npm run owner -- balance
  npm run owner -- withdraw <to> <amount>
  npm run owner -- refund <invoice id> <to> <amount>
  npm run owner -- return <payment> <to> <amount>   <payment> is shown on the dashboard
  npm run owner -- set-operator <address>`;

async function main([command, ...args]: string[]): Promise<void> {
  const { contractId, token, symbol } = requireData<Deployment>(FILES.deployment);
  const need = (count: number) => {
    if (args.length !== count) throw new Error(USAGE);
    return args;
  };
  const run = async (method: string, ...values: Parameters<typeof invoke>[3][]) => {
    const { owner } = requireData<{ owner: string }>(FILES.ownerKey);
    const { hash } = await invoke(Keypair.fromSecret(owner), contractId, method, ...values);
    console.log(`Done: https://stellar.expert/explorer/testnet/tx/${hash}`);
  };

  switch (command) {
    case 'balance': {
      const [credited, unallocated] = await Promise.all([
        view<bigint>(contractId, 'credited', arg.address(token)),
        view<bigint>(contractId, 'unallocated', arg.address(token)),
      ]);
      console.log(`Credited to invoices: ${formatAmount(credited)} ${symbol}`);
      console.log(`Unallocated:          ${formatAmount(unallocated)} ${symbol}`);
      return;
    }
    case 'withdraw': {
      const [to, amount] = need(2);
      return run('withdraw', arg.address(token), arg.address(to!), arg.i128(parseAmount(amount!)));
    }
    case 'refund': {
      const [id, to, amount] = need(3);
      return run('refund', arg.u64(BigInt(id!)), arg.address(to!), arg.i128(parseAmount(amount!)));
    }
    case 'return': {
      const [payment, to, amount] = need(3);
      const match = /^([0-9a-f]{64}):(\d+)$/.exec(payment!);
      if (!match) throw new Error(USAGE);
      return run(
        'return_transfer',
        arg.address(token), arg.address(to!), arg.i128(parseAmount(amount!)), arg.receipt(match[1]!, Number(match[2])),
      );
    }
    case 'set-operator':
      return run('set_operator', arg.address(need(1)[0]!));
    default:
      throw new Error(USAGE);
  }
}

main(process.argv.slice(2)).catch((error: Error) => {
  console.error(error.message);
  process.exitCode = 1;
});
