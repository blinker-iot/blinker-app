import { HttpClient, HttpEventType } from '@angular/common/http';
import { Injectable } from '@angular/core';
import { Subscription } from 'rxjs';
import { API } from '../../../configs/api.config';
import { type InterfaceProposal, InterfaceTile, validateProposal } from './interface-draft';
import { UiTheme } from '../../../core/device-v2/ui-theme';
import type { DeviceUiSnapshot } from '../../../core/device-v2/device-ui.port';
import { draftProposal, validateWorkflowResult, workflowDefaults, workflowManifest, workflowProgress } from './interface-workflow';
import { GenerationInputError, interfaceGenerationError as fail, isGenerationStreamError, readGenerationEvent } from './interface-generation-error';
import { generationDiagnostic } from './generation-diagnostics';

export type InterfaceGenerationResult = ReturnType<typeof validateProposal> & { warning?: string };

// The simple gateway counts UTF-8 bytes. Use a neutral label for unnamed
// controls, never the endpoint key or the live reading.
function componentTitle(title: string, index: number): string {
  const encoder = new TextEncoder();
  let hint = '';
  let remaining = 64;
  for (const char of title.trim()) {
    const glyph = /[\uD800-\uDFFF]/u.test(char) ? '\uFFFD' : char;
    remaining -= encoder.encode(glyph).length;
    if (remaining < 0) break;
    hint += glyph;
  }
  return hint.trimEnd() || '组件 ' + (index + 1);
}

/** The simple component route accepts only anonymous presentation fields. */
export function componentRequest(prompt: string, tiles: InterfaceTile[], style: UiTheme) {
  // The simple gateway has a single input category for value entry. Keep
  // picker types, choices and command bindings on the original local tiles.
  const widgets = tiles.map(({ id, title, type }, index) => ({
    id, title: componentTitle(title, index), type: type === 'color' || type === 'select' ? 'input' : type,
  }));
  return { mode: 'component', prompt, style, widgets };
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
    if (options.signal?.aborted) return Promise.reject(fail('INTERFACE_AI_CANCELLED'));
    const report = generationDiagnostic(options.snapshot ? 'WORKFLOW' : 'GENERATE');
    let body: unknown;
    const fullTitles = new Map<string, { hint: string; title: string }>();
    try {
      if (options.snapshot) {
        body = {
          mode: 'component', prompt, style,
          ...(options.base ? { baseProposal: draftProposal(options.base.tiles, options.base.summary) } : {}),
          // Device identifiers, live values, credentials and bindings remain local.
          manifest: workflowManifest(tiles, options.snapshot), defaults: workflowDefaults(tiles, options.snapshot),
        };
      } else {
        const request = componentRequest(prompt, tiles, style);
        body = request;
        request.widgets.forEach(({ id, title: hint }, i) => {
          const title = tiles[i].title.trim();
          if (title && title.startsWith(hint) && title !== hint) fullTitles.set(id, { hint, title });
        });
      }
    } catch {
      const error = new GenerationInputError();
      report(error);
      return Promise.reject(error);
    }

    return new Promise((resolve, reject) => {
      const subscription = new Subscription();
      let consumed = 0;
      let observed = '';
      let records = 0;
      let result: InterfaceGenerationResult | undefined;
      let previewed: InterfaceProposal['widgets'] = [];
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

        if (!error && result) {
          report();
          resolve(result);
        } else {
          const failure = error || fail('INTERFACE_AI_INCOMPLETE');
          report(failure);
          reject(failure);
        }
      };

      const abort = () => finish(fail('INTERFACE_AI_CANCELLED'));
      const timer = setTimeout(() => finish(fail('INTERFACE_AI_TIMEOUT')), options.snapshot ? 200000 : 55000);

      options.signal?.addEventListener('abort', abort, { once: true });

      if (options.signal?.aborted) { abort(); return; }

      const consume = (text: string, final: boolean) => {
        // Angular reports cumulative text. Even the unfinished record must
        // match the final body, except a decoder's last split character.
        if (typeof text !== 'string' || !text.startsWith(observed)) {
          throw fail('INTERFACE_AI_INVALID_RESPONSE');
        }
        if (text.length > 2 * 1024 * 1024) throw fail('INTERFACE_AI_OUTPUT_TOO_LARGE');
        observed = !final && text.endsWith('\uFFFD') ? text.slice(0, -1) : text;

        let offset = consumed;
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

          if (result) throw fail('INTERFACE_AI_INVALID_RESPONSE');
          const event = readGenerationEvent(line, end < 0, 'component', records === 0);
          records++;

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

          const preview = event.type === 'preview';
          if (preview || event.type === 'complete' || (records === 1 && event.type === undefined && event.data)) {
            const proposal = validateProposal(event.data, tiles);
            // Both gateways emit growing prefixes. Completion may add a final
            // batch and a summary, but cannot replace a widget already shown.
            if ((preview && proposal.tiles.length <= previewed.length) || previewed.some((shown, i) => {
              const next = proposal.tiles[i];
              return !next || next.id !== shown.id || next.title !== shown.title
                || next.width !== shown.width || next.emphasized !== shown.emphasized;
            })) throw fail('INTERFACE_AI_INVALID_RESPONSE');
            if (preview) {
              previewed = proposal.tiles.map(({ id, title, width, emphasized }) => ({ id, title, width, emphasized }));
            }
            // Compare streamed wire titles before restoring any shortened local labels.
            for (const tile of proposal.tiles) {
              const original = fullTitles.get(tile.id);
              if (original && tile.title === original.hint) tile.title = original.title;
            }
            if (preview) {
              options.onPreview?.(proposal);
            } else {
              result = proposal;
            }
          } else if (event.type !== 'start' || records !== 1) throw fail('INTERFACE_AI_INVALID_RESPONSE');
        }
        consumed = offset;
      };

      // HttpClient retains the normal Bearer authentication and token-refresh chain.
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
            finish(isGenerationStreamError(error) ? error : fail('INTERFACE_AI_INVALID_RESPONSE'));
          }
        },
        error: error => finish(error || fail('INTERFACE_AI_INCOMPLETE')),
        // A complete line in progress alone does not confirm the full body.
        complete: () => finish(fail('INTERFACE_AI_INCOMPLETE')),
      }));
    });
  }
}
