// Both runners share a finite inventory. Type-checking a core spec with the
// Angular tsconfig must not cause a second run under its bundled module mocks.
const typedCore = [
  'src/app/core/device-v2/ble-direct/access-registration-ports.spec.ts',
  'src/app/core/device-v2/ble-direct/bc5-acceptance-client.spec.ts',
  'src/app/core/device-v2/ble-direct/bc5-launch-profile.spec.ts',
  'src/app/core/device-v2/ble-direct/cloud-registration-install.spec.ts',
  'src/app/core/protocol/device-v2/direct-hello.spec.ts',
  'src/app/core/device-v2/provisioning/wifiprov-initial-cloud-observation.spec.ts',
  'src/app/core/services/device-v2-ble-access-registration.spec.ts',
];
export const coreSuites = [
  'src/app/core/device-v2/account-peer-id.spec.ts',
  'src/app/core/device-v2/account-client.spec.ts',
  'src/app/core/device-v2/ready-waits.spec.ts',
  'src/app/core/protocol/device-v2/presence.spec.ts',
  'src/app/core/protocol/device-v2/session.spec.ts',
  'src/app/core/device-v2/ble-direct/bc5-registered-presence.spec.ts',
  'src/app/core/device-v2/ble-direct/registration-presence-api.spec.ts',
  'src/app/core/protocol/device-v2/logical-device-reference.spec.ts',
  ...typedCore,
];
export const angularSuites = [
  'src/app/core/services/device-v2-ble-registration-presence.spec.ts',
  'src/app/sections/guide/ble-device/ble-device-registration.render.spec.ts',
];

export function checkSuiteInputs(include, isFile) {
  const expected = new Set([...typedCore, ...angularSuites].map(name => '../' + name));
  const seen = new Set(include);
  const all = [...coreSuites, ...angularSuites];
  if (coreSuites.length !== 15 || angularSuites.length !== 2 || new Set(all).size !== all.length
    || all.some(name => !/^src\/app\/(?:[a-z0-9-]+\/)+[a-z0-9.-]+\.spec\.ts$/.test(name) || !isFile(name))) {
    throw Error('Missing or repeated registration suite');
  }
  if (seen.size !== include.length || [...expected].some(name => !seen.has(name))
    || include.some(name => !expected.has(name) && !['../src/test-setup.ts',
      '../src/app/tools/bc5-acceptance/bc5-acceptance.page.ts'].includes(name))) {
    throw Error('Unexpected registration tsconfig inputs');
  }
}
