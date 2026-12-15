import { localCapabilities } from './deployment';

// Native update configuration belongs to the signed lab shell.
export const environment = {
  production: true,
  labScreenGuard: true,
  labOtaEnabled: true,
  labOppoRegistrationDirectory: true,
  labOppoBleAttemptDiagnostics: true,
  deviceV2LanEnabled: false,
  deviceV2BleBootstrapPriorityEnabled: false,
  consoleWebBaseUrl: '',
  gatewayBaseUrl: 'http://192.168.0.195:17000',
  wifiProvRekeyPilotOperation: undefined as string | undefined,
  wifiProvSealedFirstInstall: false,
  deployment: localCapabilities,
};
