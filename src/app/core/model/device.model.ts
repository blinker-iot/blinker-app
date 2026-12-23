import type { CustomPanelDocument, PanelMode } from '../device-v2/custom-panel';
import { Subject } from "rxjs";

// Inventory placeholder for devices without a user-selected 3.0 image.
export const DEFAULT_INVENTORY_IMAGE = 'diyarduino.png';

export interface DeviceCardMetricConfig {
    key: string;
    label?: string;
    unit?: string;
}

export interface DeviceCardActionConfig {
    key: string;
    label: string;
    icon?: string;
    command?: Record<string, unknown>;
}

export interface DeviceCardConfig {
    layout?: 'standard' | 'wide';
    metrics?: DeviceCardMetricConfig[];
    actions?: DeviceCardActionConfig[];
}

export interface BlinkerDevice {
    name?: string,
    displayMetadata?: import('../device-v2/display-metadata').DeviceDisplayMetadata,
    deviceName: string,
    id?: string,
    tenantId?: string,
    cloudEnabled?: boolean,
    gatewayRouted?: boolean,
    deviceType?: string,
    config: {
        broker: string,
        customName: string,
        mode: string,
        disabled?: boolean
        dashboard?: []
        elements?: string,
        layouter?: string,
        image?: string,
        isShared?: boolean,
    canEditConsole?: boolean,
        isPreview?: boolean,
        previewNearby?: boolean,
        position?: any,
        public?: any,
        showSwitch?: boolean
        card?: DeviceCardConfig,
        authKey?: string,
        component?: string,
        panelMode?: PanelMode,
        customPanel?: CustomPanelDocument,
        hiddenEndpointKeys?: string[],
        headerStyle?: 'dark' | 'light'
    },
    data: any,
    storage: any,
    subject: Subject<any>
}

export interface DeviceComponent {
    device: any;
}
