import { PACKAGE_NAME } from './protocol/types.js';
import type { HostCordisContext } from './host/dsh-types.js';
import { startNexusHost } from './host/index.js';

export const name = PACKAGE_NAME;
export const inject = ['dshLoader'];

export * from './protocol/index.js';
export * from './core/index.js';
export * from './harness/index.js';
export * from './mcp/index.js';

/** DSH Cordis 宿主插件入口。 */
export async function apply(ctx: HostCordisContext): Promise<void> {
  await startNexusHost(ctx);
}
