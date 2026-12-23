import { HttpClient, HttpEventType } from '@angular/common/http';
import { Injectable } from '@angular/core';
import { Subscription } from 'rxjs';
import { API } from '../../../configs/api.config';
import { InterfaceTile, validateProposal } from './interface-draft';
import { UiTheme } from '../../../core/device-v2/ui-theme';
import type { DeviceUiSnapshot } from '../../../core/device-v2/device-ui.port';
import { draftProposal, validateWorkflowResult, workflowDefaults, workflowManifest, workflowProgress } from './interface-workflow';
import { interfaceGenerationError as fail } from './interface-generation-error';

export type InterfaceGenerationResult = ReturnType<typeof validateProposal> & { warning?: string };

/** The simple component route accepts only anonymous presentation fields. */
export function componentRequest(prompt: string, tiles: InterfaceTile[], style: UiTheme) {
  return { mode: 'component', prompt, style, widgets: tiles.map(({ id, title, type }) => ({ id, title, type })) };
}

export interface InterfaceGenerationOptions {
  signal?: AbortSignal;
  snapshot?: DeviceUiSnapshot;

  base?: { tiles: InterfaceTile[]; summary: string };

  onProgress?: (message: string) => void;
  onPreview?: (result: InterfaceGenerationResult) => void;
}

@Injectable({ providedIn: 'root' })
export class InterfaceGenerationService {
  constructor(private readonly http: HttpClient) {}
  refine(prompt: string, tiles: InterfaceTile[], style: UiTheme,
    options: InterfaceGenerationOptions & { base: NonNullable<InterfaceGenerationOptions['base']>; snapshot: DeviceUiSnapshot }) {
    return this.generate(prompt, tiles, style, options);
  }

  generate(prompt: string, tiles: InterfaceTile[], style: UiTheme = 'natural',
    options: InterfaceGenerationOptions = {}): Promise<InterfaceGenerationResult> {
    const manifest = options.snapshot ? workflowManifest(tiles, options.snapshot) : undefined;

    return new Promise((resolve, reject) => {
      const subscription = new Subscription();
      let consumed = '';
      let records = 0;
      let result: InterfaceGenerationResult | undefined;
      let stageSeen = false;
      let draftConfiguration: unknown;
      let settled = false;
      let ignoreProgress = false;

      const finish = (error?: unknown) => {
        if (settled) return;

        settled = true;

        clearTimeout(timer);
        options.signal?.removeEventListener('abort', abort);
        subscription.unsubscribe();

        if (error) reject(error);

        else if (result) resolve(result);
        else reject(fail('INTERFACE_AI_INCOMPLETE'));
      };

      const abort = () => finish(fail('INTERFACE_AI_CANCELLED'));
      const timer = setTimeout(() => finish(fail('INTERFACE_AI_TIMEOUT')), options.snapshot ? 200000 : 55000);

      options.signal?.addEventListener('abort', abort, { once: true });

      if (options.signal?.aborted) { abort(); return; }

      const consume = (text: string, final: boolean) => {
        // Angular progress carries cumulative text. Only complete lines are
        // committed: the unfinished tail may still contain a split character.
        if (typeof text !== 'string' || text.length > 2 * 1024 * 1024 || !text.startsWith(consumed)) {
          throw fail('INTERFACE_AI_INVALID_RESPONSE');
        }

        let offset = consumed.length;
        while (!settled && offset < text.length) {
          const end = text.indexOf('\n', offset);

          if (end < 0 && !final) {
            // No further record is legal after complete, even a fragment
            // which a later truncated response might otherwise hide.
            if (result && text.slice(offset).trim()) throw fail('INTERFACE_AI_INVALID_RESPONSE');
            break;
          }

          const line = text.slice(offset, end < 0 ? text.length : end).trim();
          offset = end < 0 ? text.length : end + 1;

          if (!line) continue;

          const event = JSON.parse(line);

          if (result || !event || typeof event !== 'object' || Array.isArray(event)) throw fail('INTERFACE_AI_INVALID_RESPONSE');
          records++;
          // A gateway failure can carry a data object. Never treat its
          // payload as a successful legacy single-response proposal.
          if (event.type === 'error' || event.errorCode || event.error || event.success === false
            || (event.status !== undefined && event.status !== 200)
            || (event.code && ![200, '200', '0'].includes(event.code))) {
            throw fail(event.errorCode || event.code || 'INTERFACE_AI_GENERATION_FAILED');
          }
          if (event.mode !== undefined && event.mode !== 'component') throw fail('INTERFACE_AI_INVALID_RESPONSE');

          if (options.snapshot) {
            if (event.type === 'stage') {
              if (stageSeen || draftConfiguration) throw fail('INTERFACE_AI_INVALID_RESPONSE');
              const message = workflowProgress(event.stage, event.round);
              stageSeen = true;
              options.onProgress?.(message);
            } else if (event.type === 'draft') {
              // Round zero echoes the refinement base, never a new result.
              if (draftConfiguration || (event.round === 0 && (!options.base || records !== 1))) {
                throw fail('INTERFACE_AI_INVALID_RESPONSE');
              }
              const draft = validateWorkflowResult(event.data, tiles, options.snapshot, style, event.round);
              if (event.round === 1) draftConfiguration = event.data.proposal;
              options.onPreview?.(draft);
            } else if (event.type === 'complete') {
              if (!draftConfiguration || event.round !== 1 || JSON.stringify(event.data?.proposal) !== JSON.stringify(draftConfiguration)) {
                throw fail('INTERFACE_AI_INVALID_RESPONSE');
              }
              result = validateWorkflowResult(event.data, tiles, options.snapshot, style, event.round);
            } else throw fail('INTERFACE_AI_INVALID_RESPONSE');

            continue;
          }

          if (event.type === 'preview') {
            const preview = validateProposal(event.data, tiles);
            options.onPreview?.(preview);
          } else if (event.type === 'complete' || (records === 1 && event.type === undefined && event.data)) {
            result = validateProposal(event.data, tiles);
          } else if (event.type !== 'start' || records !== 1) throw fail('INTERFACE_AI_INVALID_RESPONSE');
        }
        consumed = text.slice(0, offset);
      };

      // HttpClient retains the normal Bearer authentication and token-refresh chain.
      const body = options.snapshot ? {
        mode: 'component', prompt, style,
        ...(options.base ? { baseProposal: draftProposal(options.base.tiles, options.base.summary) } : {}),
        // Device identifiers, live values, credentials and bindings remain local.
        manifest, defaults: workflowDefaults(tiles, options.snapshot),
      } : componentRequest(prompt, tiles, style);
      subscription.add(this.http.post(options.base ? API.INTERFACE_REFINE : options.snapshot ? API.INTERFACE_WORKFLOW : API.INTERFACE_GENERATE, body,
        { headers: { Accept: 'application/x-ndjson' }, observe: 'events', responseType: 'text', reportProgress: true }).subscribe({
        next: event => {
          if (settled) return;
          try {
            if (event.type === HttpEventType.ResponseHeader) ignoreProgress = event.status >= 400;
            if (event.type === HttpEventType.DownloadProgress && !ignoreProgress && event.partialText) consume(event.partialText, false);
            if (event.type === HttpEventType.Response) {
              if (!event.ok) throw fail('INTERFACE_AI_INVALID_RESPONSE');
              consume(event.body ?? '', true);
              finish();
            }
          } catch (error) {
            finish((error as { code?: string })?.code ? error : fail('INTERFACE_AI_INVALID_RESPONSE'));
          }
        },
        error: error => finish(error || fail('INTERFACE_AI_INCOMPLETE')),
        // A complete line in progress alone does not confirm the full body.
        complete: () => finish(fail('INTERFACE_AI_INCOMPLETE')),
      }));
    });
  }
}
