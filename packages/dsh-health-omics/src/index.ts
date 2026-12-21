/**
 * `@lifemesh/dsh-health-omics` — raw omics storage engine and host of the
 * Python sidecar. Provides `healthOmics` and `healthSidecar`.
 */
import type { Context } from '@deepseek-ai/cordis';
import Schema from '@deepseek-ai/schemastery';
import type {} from '@lifemesh/dsh-health-core/contracts';
import { SidecarManager } from '@lifemesh/dsh-health-core/sidecar';
import { VaultService } from '@lifemesh/dsh-health-vault';
import { OmicsService } from './omics.ts';

export const name = 'health-omics';
export const inject = ['healthVault'] as const;

export const Config = Schema.object({
  python: Schema.string().description('Use this Python interpreter as the sidecar (its dependencies must already be installed); skips the managed venv.'),
  sidecarDir: Schema.string().description('Directory of the sidecar package (pyproject.toml). Default: $LIFEMESH_SIDECAR_DIR, then the bundled copy.'),
  uv: Schema.union([Schema.string(), Schema.const(false)]).description('uv binary for the managed Python 3.12 venv; false forces python -m venv + pip.'),
  pythonVersion: Schema.string().default('3.12'),
  idleShutdownMinutes: Schema.number().min(0).default(10).description('Stop the sidecar after this many idle minutes (0 keeps it running).'),
});

export type OmicsConfig = {
  python?: string;
  sidecarDir?: string;
  uv?: string | false;
  pythonVersion?: string;
  idleShutdownMinutes?: number;
};

export { OmicsService, OmicsError, CPIC_GENES, sanitizeVcf } from './omics.ts';
export { LoopbackRangeProxy, parseRangeHeader } from './range-proxy.ts';
export { detectOmicsFormat } from './format.ts';
export { variantObservation, variantObservations, variantObservationBundle, genomicHgvs, variantUid, type VariantCall, type VariantObservationOptions } from './fhir.ts';
export { evaluateProbes, validateProbeSpec } from './probes.ts';
export type { ProbeClause, ProbeSpec, ProbeOutcome } from './probes.ts';

export async function apply(ctx: Context, config: OmicsConfig = {}): Promise<void> {
  const vault: VaultService = ctx.healthVault as VaultService;
  const python = config.python || process.env.LIFEMESH_SIDECAR_PYTHON;
  const sidecar = new SidecarManager({
    paths: vault.paths,
    ...(python ? { python } : {}),
    ...(config.sidecarDir ? { packageDir: config.sidecarDir } : {}),
    ...(config.uv !== undefined ? { uv: config.uv } : {}),
    ...(config.pythonVersion ? { pythonVersion: config.pythonVersion } : {}),
    ...(config.idleShutdownMinutes !== undefined ? { idleShutdownMs: config.idleShutdownMinutes * 60_000 } : {}),
    logger: ctx.logger('health-sidecar'),
  });
  ctx.provide('healthSidecar', sidecar);
  const service = new OmicsService(vault, sidecar, vault.paths, {
    info: (m) => ctx.logger(name).info(m),
    warn: (m) => ctx.logger(name).warn(m),
    error: (m) => ctx.logger(name).error(m),
  });
  ctx.provide('healthOmics', service);
  ctx.effect(
    () => () => {
      void service.dispose();
      void sidecar.shutdown();
    },
    name,
  );
}

/**
 * The same plugin as a default export. Cordis reads `name`, `inject` and
 * `Config` off the object it is handed, so `import plugin from "…"` and
 * `import * as plugin from "…"` both work.
 */
export default { name, inject, Config, apply };
