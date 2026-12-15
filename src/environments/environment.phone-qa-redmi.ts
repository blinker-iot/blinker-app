import { localCapabilities } from './deployment';

// Native update configuration belongs to the signed lab shell.
export const environment = {
  production: false,
  labScreenGuard: true,
  labOtaEnabled: true,
  deviceV2LanEnabled: false,
  deviceV2BleBootstrapPriorityEnabled: false,
  consoleWebBaseUrl: '',
  gatewayBaseUrl: 'http://192.168.1.154:17000',
  wifiProvRekeyPilotOperation: undefined as string | undefined,
  wifiProvSealedFirstInstall: false,
  deployment: localCapabilities,
};
