import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import solc from 'solc';
import { createPublicClient, createWalletClient, formatEther, http, parseEther, toHex } from 'viem';
import { foundry } from 'viem/chains';

const require = createRequire(import.meta.url);
export const nonce = () => toHex(randomBytes(32));

function compile() {
  const input = {
    language: 'Solidity',
    sources: { 'LifeMeshLab.sol': { content: readFileSync(new URL('./LifeMeshLab.sol', import.meta.url), 'utf8') } },
    settings: {
      evmVersion: 'shanghai', optimizer: { enabled: true, runs: 200 },
      outputSelection: { '*': { '*': ['abi', 'evm.bytecode.object'] } },
    },
  };
  const output = JSON.parse(solc.compile(JSON.stringify(input), {
    import(path) {
      if (!path.startsWith('@openzeppelin/contracts/') || path.includes('..')) return { error: 'Unsupported import' };
      return { contents: readFileSync(require.resolve(path), 'utf8') };
    },
  }));
  for (const err of output.errors ?? []) if (err.severity === 'error') throw Error(err.formattedMessage);
  const contract = output.contracts['LifeMeshLab.sol'].LifeMeshLab;
  return { abi: contract.abi, bytecode: '0x' + contract.evm.bytecode.object };
}

// Start our own loopback node. Accept neither RPC URLs nor wallet material.
export async function runLab(exercise, chainId = foundry.id) {
  const { abi, bytecode } = compile();
  const bin = require.resolve('@foundry-rs/anvil-' + process.platform + '-' +
    (process.arch === 'x64' ? 'amd64' : process.arch) + '/bin/anvil' + (process.platform === 'win32' ? '.exe' : ''));
  const proc = spawn(bin, ['--host', '127.0.0.1', '--port', '0', '--chain-id', String(chainId)], {
    stdio: ['ignore', 'pipe', 'ignore'], env: { NO_COLOR: '1', PATH: process.env.PATH },
  });
  const lines = createInterface({ input: proc.stdout });
  const timeout = setTimeout(() => proc.kill(), 12000);
  try {
    let url;
    for await (const line of lines) {
      const match = line.match(/Listening on 127\.0\.0\.1:(\d+)/);
      if (match) { url = 'http://127.0.0.1:' + match[1]; break; }
    }
    if (!url) throw Error('Local Anvil did not start');
    clearTimeout(timeout);
    const config = { chain: { ...foundry, id: chainId }, transport: http(url, { retryCount: 0 }) };
    const rpc = createPublicClient(config);
    const wallet = createWalletClient(config);
    if (await rpc.getChainId() !== chainId) throw Error('Unexpected test chain');
    const [admin, issuer, treasury, recipient] = await wallet.getAddresses();
    async function mine(tx) {
      const hash = await tx;
      const receipt = await rpc.waitForTransactionReceipt({ hash, timeout: 5000 });
      if (receipt.status !== 'success') throw Error('Transaction reverted');
      return receipt;
    }
    const deployment = await mine(wallet.deployContract({
      abi, bytecode, account: admin, args: [issuer, treasury, parseEther('1000')],
    }));
    const address = deployment.contractAddress;
    const read = (functionName, ...args) => rpc.readContract({ address, abi, functionName, args });
    const simulate = (account, functionName, ...args) => rpc.simulateContract({ account, address, abi, functionName, args });
    async function write(...call) {
      const { request } = await simulate(...call);
      return mine(wallet.writeContract(request));
    }
    return await exercise({ read, write, simulate, admin, issuer, treasury, recipient });
  } finally {
    clearTimeout(timeout);
    lines.close();
    if (proc.exitCode === null && proc.signalCode === null) {
      const done = once(proc, 'exit');
      proc.kill();
      await done;
    }
  }
}

export async function demo({ read, write, issuer, treasury, recipient }) {
  await write(issuer, 'issueBatch', nonce(), parseEther('100'));
  await write(treasury, 'transfer', recipient, parseEther('25'));
  return {
    chainId: foundry.id, symbol: await read('symbol'), cap: formatEther(await read('cap')),
    supply: formatEther(await read('totalSupply')), reserve: formatEther(await read('balanceOf', treasury)),
    transferred: formatEther(await read('balanceOf', recipient)),
  };
}
if (process.argv[1] === fileURLToPath(import.meta.url)) console.log(JSON.stringify(await runLab(demo), null, 2));
