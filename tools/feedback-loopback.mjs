/**
 * Pipe one approved, canonical App preview through FeedbackService to the
 * disposable Rust preview_from_app fixture. No account, cookies or API host
 * from a configured build. Never print the request or a raw response.
 */
import { build } from 'esbuild';
import { createHash } from 'node:crypto';
import { request } from 'node:http';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
function check(value) { if (!value) throw new Error('fixture check failed'); }

async function main() {
  const endpoint = process.env.BLINKER_TEST_FEEDBACK_ORIGIN;
  const expected = process.env.BLINKER_TEST_FEEDBACK_STATE ?? 'created';
  check(['created','failed','pending'].includes(expected));
  const match = /^http:\/\/127\.0\.0\.1:([1-9]\d{3,4})$/.exec(endpoint ?? '');
  check(match && +match[1] >= 1024 && +match[1] <= 65535);
  let text = '';
  process.stdin.setEncoding('utf8');
  for await (const chunk of process.stdin) {
    text += chunk;
    check(Buffer.byteLength(text) <= 32768);
  }
  const output = await build({
    absWorkingDir:root, write:false, bundle:true, format:'esm', platform:'node',
    logLevel:'silent', target:'node22', tsconfig:'tsconfig.app.json',
    stdin:{resolveDir:root, loader:'ts', contents:[
      "import '@angular/compiler';",
      "import { HttpClient, HttpResponse, HttpErrorResponse } from '@angular/common/http';",
      "import { from } from 'rxjs';",
      "import { FeedbackService, FeedbackDiagnostics } from './src/app/sections/feedback/feedback.service';",
      "import { parseFeedbackDiagnosticText } from './src/app/sections/feedback/feedback-diagnostics-contract.js';",
      "export function run(preview, transmit) {",
      "  const snapshot = parseFeedbackDiagnosticText(preview);",
      "  const client = new HttpClient({ handle(req) {",
      "    return from(transmit(req.method, req.url, req.serializeBody()).then(({status,body}) => {",
      "      if (status !== 201) throw new HttpErrorResponse({status,error:body});",
      "      return new HttpResponse({status,body});",
      "    }));",
      "  }});",
      "  return new FeedbackService(client,new FeedbackDiagnostics()).newFeedback(",
      "    {title:'Feedback delivery fixture', content:'Loopback only', label:'bug',",
      "     email:'private@example.invalid', userAgent:'local-agent'},",
      "    {diagnosticsSnapshot:snapshot});",
      "}",
    ].join('\n')},
    plugins:[{name:'fixture-environment',setup(esbuild) {
      esbuild.onResolve({filter:/\/environments\/environment$/}, () => ({path:'offline', namespace:'fixture'}));
      esbuild.onLoad({filter:/.*/,namespace:'fixture'}, () => ({
        contents:'export const environment = {gatewayBaseUrl:' + JSON.stringify(endpoint) + '};'
      }));
    }}],
  });
  const source = Buffer.from(output.outputFiles[0].contents).toString('base64');
  const app = await import('data:text/javascript;base64,' + source);
  let submitted = 0;
  let status;
  const actual = await app.run(text, (method, url, body) => {
    check(++submitted === 1 && method === 'POST' && url === endpoint + '/api/v1/feedback/submit');
    check(JSON.parse(body).diagnostics === text);
    return new Promise((resolve, reject) => {
      const req = request({
        host:'127.0.0.1',port:Number(match[1]),path:'/api/v1/feedback/submit',method,
        agent:false,headers:{'content-type':'application/json','content-length':Buffer.byteLength(body)},
      }, res => {
        let data = '';
        res.setEncoding('utf8');
        res.on('data', chunk => { data += chunk; if (data.length > 4096) res.destroy(); });
        res.on('error', reject);
        res.on('end', () => {
          try {
            check(!data.includes('[App diagnostics'));
            status = res.statusCode;
            resolve({status, body:JSON.parse(data)});
          } catch (error) { reject(error); }
        });
      });
      req.on('error', reject);
      req.setTimeout(6000, () => req.destroy(new Error('local fixture timed out')));
      req.end(body);
    });
  });
  check(submitted === 1 && actual.feedbackId > 0);
  if (expected === 'created') {
    check(status === 201 && actual.status === 'complete' && actual.diagnosticsStatus === 'CONFIRMED');
  } else {
    check(status === (expected === 'failed' ? 502 : 503) && actual.status === 'partial'
      && actual.issueStatus === expected && actual.diagnosticsStatus === 'UNCONFIRMED');
  }
  console.log(JSON.stringify({
    status, receipt:actual.diagnosticsStatus, requests:submitted, bytes:Buffer.byteLength(text),
    events:JSON.parse(text.slice(text.indexOf('\n') + 1)).events.length,
    sha256:createHash('sha256').update(text).digest('hex'),
  }));
}

main().catch(() => {
  console.error('Local feedback interop did not confirm the preview');
  process.exitCode = 1;
});
