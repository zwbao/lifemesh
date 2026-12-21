import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseEther, zeroHash } from 'viem';
import { demo, nonce, runLab } from './lab.mjs';

test('local deployment, issuance, transfer, permissions and supply invariants', async t => {
  await runLab(async lab => {
    const { read, write, simulate, admin, issuer, treasury, recipient } = lab;
    const id = nonce();
    const denied = (actor, key, amount, error) => assert.rejects(
      simulate(actor, 'issueBatch', key, amount), e => e.cause?.data?.errorName === error);
    await t.test('starts empty and mints only to the treasury', async () => {
      assert.equal(await read('totalSupply'), 0n);
      assert.deepEqual(await demo(lab), {
        chainId: 31337, symbol: 'tMESH', cap: '1000', supply: '100', reserve: '75', transferred: '25',
      });
    });
    await t.test('admin, treasury and ordinary recipients cannot issue', async () => {
      for (const actor of [admin, treasury, recipient]) {
        await denied(actor, id, 1n, 'AccessControlUnauthorizedAccount');
      }
    });
    await t.test('empty and oversized batches fail without consuming nonce', async () => {
      await denied(issuer, zeroHash, 1n, 'InvalidBatch');
      await denied(issuer, id, 0n, 'InvalidBatch');
      await denied(issuer, id, parseEther('901'), 'ERC20ExceededCap');
      assert.equal(await read('issued', id), false);
    });
    await t.test('no duplicate issue or overflow even at cap', async () => {
      await write(issuer, 'issueBatch', id, parseEther('900'));
      await denied(issuer, id, 1n, 'AlreadyIssued');
      await denied(issuer, nonce(), 1n, 'ERC20ExceededCap');
      assert.equal(await read('totalSupply'), await read('cap'));
    });
    await t.test('revocation takes effect immediately', async () => {
      await write(admin, 'revokeRole', await read('ISSUER_ROLE'), issuer);
      await denied(issuer, nonce(), 1n, 'AccessControlUnauthorizedAccount');
    });
  });
});
test('constructor rejects a second isolated node with a different chain ID', async () => {
  await assert.rejects(runLab(demo, 31338), /LocalOnly|revert/i);
});
