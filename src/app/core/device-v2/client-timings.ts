import { signal } from '@angular/core';
import type { CommandFailureStage } from '../protocol/device-v2/command-outcome';

export type TimingPage = 'control' | 'timer';
export type TimingOperation = 'command' | 'open' | 'refresh' | 'initialize' | 'create' | 'replace' | 'remove' | 'start' | 'enable' | 'retry';
export type TimingOutcome = 'running' | 'success' | 'failure' | 'cancelled';
export type TimingEvidence = 'none' | 'protocol-return' | 'fresh' | 'historical' | 'list-read';
export type ClientTimingFailureCode = 'DEVICE_V2_TARGET_UNREACHABLE' | 'DEVICE_V2_COMMAND_OUTCOME_UNKNOWN'
  | 'DEVICE_V2_READY_TIMEOUT' | 'DEVICE_V2_READY_RETIRED' | 'DEVICE_V2_READY_CANCELLED'
  | 'DEVICE_UI_COMMAND_PENDING' | 'DEVICE_UI_COMMAND_CAPACITY' | 'DEVICE_V2_WIRE_REJECTION' | 'OTHER';
export interface ClientTimingDiagnostic {
  code: ClientTimingFailureCode;
  commandStage?: CommandFailureStage;
  publishAttempts?: number;
  wireError?: number;
  carrier?: 'cloud' | 'ble' | 'lan';
  viewReady?: boolean; cloudAccountReady?: boolean; connectionOpen?: boolean; synchronized?: boolean;
  manifestAccepted?: boolean; stateFresh?: boolean;
}
export interface ClientTimingPhases {
  openMs: number | null; bootstrapMs: number | null; journalMs: number | null;
  queueMs: number | null; commandMs: number | null;
  submissionMs: number | null; dispatchWaitMs: number | null; confirmationMs: number | null; refreshMs: number | null;
}
export interface ClientTimingRecord {
  id: number; page: TimingPage; operation: TimingOperation; outcome: TimingOutcome;
  evidence: TimingEvidence; physicalExecution: 'unobserved'; elapsedMs: number; phases: ClientTimingPhases;
  diagnostic?: ClientTimingDiagnostic;
}
export interface ClientTimingTrace {
  elapsed(): number;
  update(phases: Partial<ClientTimingPhases>, evidence?: TimingEvidence): void;
  finish(outcome: Exclude<TimingOutcome, 'running'>, phases?: Partial<ClientTimingPhases>, evidence?: TimingEvidence,
    diagnostic?: ClientTimingDiagnostic): void;
}

const operations: TimingOperation[] = ['command', 'open', 'refresh', 'initialize', 'create', 'replace', 'remove', 'start', 'enable', 'retry'];
const evidenceKinds: TimingEvidence[] = ['none', 'protocol-return', 'fresh', 'historical', 'list-read'];
const failureCodes: ClientTimingFailureCode[] = ['DEVICE_V2_TARGET_UNREACHABLE', 'DEVICE_V2_COMMAND_OUTCOME_UNKNOWN',
  'DEVICE_V2_READY_TIMEOUT', 'DEVICE_V2_READY_RETIRED', 'DEVICE_V2_READY_CANCELLED', 'DEVICE_UI_COMMAND_PENDING',
  'DEVICE_UI_COMMAND_CAPACITY', 'DEVICE_V2_WIRE_REJECTION', 'OTHER'];
export function clientTimingFailureCode(value: unknown): ClientTimingFailureCode {
  return failureCodes.includes(value as ClientTimingFailureCode) ? value as ClientTimingFailureCode : 'OTHER';
}
const commandStageNames: Record<CommandFailureStage, string> = {
  'publish-timeout': '等待发送完成超时', 'publish-rejected': '发送通道报错', 'publish-capacity': '发送队列已满',
  'reply-timeout': '等待指令回执超时', 'reply-invalid': '回执校验失败', 'route-internal': '路由内部错误',
  'session-ended': '会话结束', 'target-lost': '设备连接中断',
};
function diagnosticCopy(value: ClientTimingDiagnostic): ClientTimingDiagnostic {
  const result: ClientTimingDiagnostic = { code: clientTimingFailureCode(value.code) };
  if (result.code === 'DEVICE_V2_COMMAND_OUTCOME_UNKNOWN' && typeof value.commandStage === 'string'
    && Object.prototype.hasOwnProperty.call(commandStageNames, value.commandStage)) {
    result.commandStage = value.commandStage;
    // One original send plus at most three retries of the same protocol frame.
    const count = value.publishAttempts;
    if (typeof count === 'number' && Number.isInteger(count) && count >= 1 && count <= 4) result.publishAttempts = count;
  }
  if (result.code === 'DEVICE_V2_WIRE_REJECTION' && Number.isInteger(value.wireError)
    && value.wireError! >= 1 && value.wireError! <= 12) result.wireError = value.wireError;
  if (value.carrier === 'cloud' || value.carrier === 'ble' || value.carrier === 'lan') result.carrier = value.carrier;
  for (const key of ['viewReady', 'cloudAccountReady', 'connectionOpen', 'synchronized', 'manifestAccepted', 'stateFresh'] as const) {
    if (typeof value[key] === 'boolean') result[key] = value[key];
  }
  return result;
}
const copy = <T>(value: T): T => JSON.parse(JSON.stringify(value));
const millis = (value: number) => Number.isFinite(value) ? Math.round(Math.max(0, value) * 10) / 10 : 0;

// Only fixed enums, readiness booleans and numeric durations are retained. Never log a
// device/endpoint ID, error message, request, response or credential here.
export class ClientTimingBuffer {
  readonly capacity = 64;
  private serial = 0;
  private readonly records = signal<ClientTimingRecord[]>([]);
  constructor(private readonly now = () => performance.now(),
    private readonly emit = (json: string) => console.info('[BLINKER_CLIENT_TIMING] ' + json)) {}

  read(page?: TimingPage) {
    return { version: 1, capacity: this.capacity, records: copy(this.records().filter(r => !page || r.page === page)) };
  }
  json(page?: TimingPage): string { return JSON.stringify(this.read(page)); }
  begin(page: TimingPage, operation: TimingOperation, startedAt?: number): ClientTimingTrace {
    // A confirmed BLE action may already have spent part of its budget closing the dialog.
    // Only the elapsed duration is published, never the monotonic timestamp.
    const now = this.now();
    const started = typeof startedAt === 'number' && startedAt >= 0 && startedAt <= now ? startedAt : now;
    let ended = false;
    const record: ClientTimingRecord = { id: ++this.serial, page: page === 'timer' ? 'timer' : 'control',
      operation: operations.includes(operation) ? operation : 'command', outcome: 'running', evidence: 'none',
      physicalExecution: 'unobserved', elapsedMs: millis(now - started),
      phases: { openMs: null, bootstrapMs: null, journalMs: null, queueMs: null, commandMs: null,
        submissionMs: null, dispatchWaitMs: null, confirmationMs: null, refreshMs: null } };
    const publish = () => {
      const owned = copy(record);
      this.records.update(rows => rows.map(row => row.id === record.id ? owned : row));
      try { this.emit(JSON.stringify(owned)); } catch { /* Diagnostics cannot change command/journal outcomes. */ }
    };
    const elapsed = () => millis(this.now() - started);
    const update = (phases: Partial<ClientTimingPhases> = {}, evidence: TimingEvidence = record.evidence) => {
      record.elapsedMs = elapsed();
      for (const key of Object.keys(record.phases) as (keyof ClientTimingPhases)[]) {
        const value = phases[key];
        if (value === null || typeof value === 'number' && Number.isFinite(value)) record.phases[key] = value === null ? null : millis(value);
      }
      record.evidence = evidenceKinds.includes(evidence) ? evidence : 'none';
    };
    this.records.update(rows => [...rows.slice(-(this.capacity - 1)), copy(record)]);
    publish();
    return {
      elapsed,
      update: (phases, evidence) => { if (!ended) { update(phases, evidence); publish(); } },
      finish: (outcome, phases, evidence, diagnostic) => {
        if (ended) return;
        ended = true; update(phases, evidence);
        record.outcome = outcome === 'success' || outcome === 'cancelled' ? outcome : 'failure';
        if (record.outcome === 'failure' && diagnostic && typeof diagnostic === 'object') {
          record.diagnostic = diagnosticCopy(diagnostic);
        }
        publish();
      },
    };
  }
}

export const clientTimings = new ClientTimingBuffer();
export const clientTimingReader = Object.freeze({ read: () => clientTimings.read(), json: () => clientTimings.json() });
declare global { interface Window { __BLINKER_CLIENT_TIMINGS__: typeof clientTimingReader; } }
if (typeof window !== 'undefined') window.__BLINKER_CLIENT_TIMINGS__ = clientTimingReader;

export function clientTimingSummary(page: TimingPage): string {
  const rows = clientTimings.read(page).records, record = rows[rows.length - 1];
  if (!record) return '';
  const outcome = { running: '进行中', success: '成功', failure: '失败', cancelled: '已取消' }[record.outcome];
  const phases = record.phases, parts = [`客户端 #${record.id} ${outcome} ${Math.round(record.elapsedMs)} ms`];
  if (record.evidence === 'protocol-return') parts.push('协议调用返回');
  if (record.evidence === 'historical') parts.push('历史管理确认');
  if (record.evidence === 'fresh') parts.push('新鲜管理确认');
  if (phases.openMs !== null) parts.push(`页面准备 ${Math.round(phases.openMs)} ms`);
  if (phases.bootstrapMs !== null) parts.push(`启动等待 ${Math.round(phases.bootstrapMs)} ms`);
  if (phases.journalMs !== null) parts.push(`本地记录 ${Math.round(phases.journalMs)} ms`);
  if (phases.queueMs !== null) parts.push(`本页排队 ${Math.round(phases.queueMs)} ms`);
  if (phases.commandMs !== null) parts.push(`命令调用 ${Math.round(phases.commandMs)} ms`);
  if (phases.submissionMs !== null) parts.push(`提交 ${Math.round(phases.submissionMs)} ms`);
  if (phases.refreshMs !== null) parts.push(`列表读取 ${Math.round(phases.refreshMs)} ms`);
  if (record.diagnostic?.commandStage) {
    parts.push(commandStageNames[record.diagnostic.commandStage]);
    if (record.diagnostic.publishAttempts) parts.push(`调用发送通道 ${record.diagnostic.publishAttempts} 次`);
  } else if (record.diagnostic) parts.push(`原因 ${record.diagnostic.code}`);
  parts.push('物理执行未观测');
  return parts.join('；');
}
