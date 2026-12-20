import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { JSDOM } from 'jsdom';

const read = path => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');

test('push QA keeps the WeChat associated domain and adds only development APNs', () => {
  const domainKey = 'com.apple.developer.associated-domains';
  for (const qa of [false, true]) {
    const file = qa ? 'PushQA' : 'App';
    const dom = new JSDOM(read(`ios/App/App/${file}.entitlements`), { contentType: 'application/xml' });
    try {
      const dict = dom.window.document.querySelector('plist > dict');
      const keys = [...dict.children].filter(node => node.localName === 'key');
      const expected = qa ? [domainKey, 'aps-environment'] : [domainKey];
      assert.deepEqual(keys.map(key => key.textContent).sort(), expected.sort());
      const value = name => keys.find(key => key.textContent === name).nextElementSibling;
      const domains = value(domainKey);
      assert.equal(domains.localName, 'array');
      assert.deepEqual([...domains.children].map(node => [node.localName, node.textContent]),
        [['string', 'applinks:iot.yiyu.pro']]);
      if (qa) {
        assert.equal(value('aps-environment').localName, 'string');
        assert.equal(value('aps-environment').textContent, 'development');
      }
    } finally {
      dom.window.close();
    }
  }
});

test('only the dedicated QA profile selects APNs callbacks and push entitlements', () => {
  const qa = read('ios/App/PushQA.xcconfig');
  assert.match(qa, /^CODE_SIGN_ENTITLEMENTS\s*=\s*App\/PushQA\.entitlements\s*$/m);
  assert.match(qa, /^SWIFT_ACTIVE_COMPILATION_CONDITIONS\s*=.*\bBLINKER_IOS_PUSH_QA\b/m);
  assert.doesNotMatch(qa, /^\s*PRODUCT_BUNDLE_IDENTIFIER\s*=/m);

  const project = read('ios/App/App.xcodeproj/project.pbxproj');
  const configs = [...project.matchAll(/buildSettings = \{([^{}]*)\};\s*name = (Debug|Release);/g)]
    .filter(([, settings]) => settings.includes('INFOPLIST_FILE = App/Info.plist;'));
  assert.deepEqual(configs.map(([, , name]) => name).sort(), ['Debug', 'Release']);
  for (const [, settings] of configs) {
    assert.match(settings, /PRODUCT_BUNDLE_IDENTIFIER = tech\.diandeng\.iot;/);
    assert.match(settings, /CODE_SIGN_ENTITLEMENTS = App\/App\.entitlements;/);
    assert.doesNotMatch(settings, /BLINKER_IOS_PUSH_QA|PushQA\.entitlements/);
  }
});
