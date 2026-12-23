'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');

const app = path.resolve(__dirname, '..');
const leaflet = path.join(app, 'node_modules/leaflet');
const { buildSync } = require('esbuild');
const { chromium } = require(process.env.WIDGET_BROWSER_DRIVER || 'playwright');
const evidence = path.resolve(app, process.env.GIS_EVIDENCE || '.gis-build/evidence');
fs.mkdirSync(evidence, { recursive: true });
const originalRenderer = process.argv.includes('--original-renderer');
const legacy = process.env.GIS_LEGACY_MODULES;
if (originalRenderer && !legacy) throw new Error('Set GIS_LEGACY_MODULES for the legacy comparison');
const reportFile = path.join(evidence, originalRenderer ? 'heatmap-embed-zero-red.json' : 'heatmap-embed.json');
const screenshotFile = path.join(evidence, 'heatmap-embed.png');
const report = {
  observedAt: new Date().toISOString(),
  source: { legacyGit: '61caebd378e0dba7d90346f4a2d3d9a0f6f3322d',
    appBase: 'a93244919c7064a1ac38810b755594f00168201e' },
  versions: {},
  files: {},
  externalRequests: 0,
  syntheticOnly: true,
  originalRenderer,
  strictRenderer: !originalRenderer,
  passed: false,
};
const sources = {
  leaflet: path.join(leaflet, 'dist/leaflet.js'),
  renderer: originalRenderer ? path.join(legacy, 'heatmap.js/build/heatmap.js') : path.join(app, 'src/app/core/maps/vendor/heatmap.js'),
  overlay: path.join(app, 'src/app/core/maps/vendor/leaflet-heatmap.js'),
};
const hash = file => createHash('sha256').update(fs.readFileSync(file)).digest('hex');

async function verify() {
  let browser;
  try {
    for (const [name, file] of Object.entries(sources)) {
      assert.ok(fs.statSync(file).isFile());
      report.files[name] = hash(file);
    }
    report.versions = {
      leaflet: JSON.parse(fs.readFileSync(path.join(leaflet, 'package.json'))).version,
      renderer: legacy ? JSON.parse(fs.readFileSync(path.join(legacy, 'heatmap.js/package.json'))).version : null,
      overlay: legacy ? JSON.parse(fs.readFileSync(path.join(legacy, 'leaflet-heatmap/package.json'))).version : null,
    };
    assert.equal(report.versions.leaflet, '1.9.4');
    if (legacy) assert.equal(report.versions.renderer, '2.0.5');
    if (legacy) assert.equal(report.versions.overlay, '1.0.0');
    const bundle = buildSync({
      entryPoints: [path.join(app, 'src/app/core/maps/device-heatmap.ts')],
      bundle: true, write: false, platform: 'browser', format: 'iife', globalName: 'HeatmapEmbed', logLevel: 'silent',
    }).outputFiles[0].text;
    const executablePath = process.env.WIDGET_BROWSER_EXECUTABLE;
    if (executablePath) assert.ok(path.isAbsolute(executablePath), 'Browser executable path must be absolute');
    browser = await chromium.launch({ headless: true, ...(executablePath ? { executablePath } : {}), args: ['--disable-background-networking', '--host-resolver-rules=MAP * ~NOTFOUND'] });
    const page = await browser.newPage({ viewport: { width: 760, height: 590 } });
    await page.route('**/*', route => { report.externalRequests++; return route.abort(); });
    await page.setContent('<style>body{margin:0;background:#e7ebe8}#map{width:760px;height:590px;background:#edf1ed}</style><div id="map"></div>');
    await page.addStyleTag({ path: path.join(leaflet, 'dist/leaflet.css') });
    for (const [name, file] of Object.entries(sources)) {
      if (name === 'renderer' && !originalRenderer) {
        await page.addScriptTag({ content: "'use strict';\n" + fs.readFileSync(file, 'utf8') });
      } else await page.addScriptTag({ path: file });
    }
    await page.addScriptTag({ content: bundle });
    report.checks = await page.evaluate(async () => {
      const must = (value, message) => { if (!value) throw Error(message); };
      const context = { authority: 'http://127.0.0.1/synthetic', accountId: 'synthetic-owner', sessionEpoch: 1 };
      const sample = (id, latitude, longitude, value, unit = 'µg/m³') => ({
        context: { ...context },
        location: { logicalDeviceId: id, revision: 1,
          location: { longitude, latitude, source: 'manual', coordinateSystem: 'WGS84' }, updatedAt: 1000 },
        snapshot: { manifestAccepted: true, stateFresh: true, manifestRevision: 1, manifestFingerprint: 'synthetic',
          stateRevision: 1, endpoints: [{ id: 1, key: 'pm25', role: 'property', valueType: 'number',
            value, unit, readable: true, writable: false, notifies: false }] },
      });
      const first = sample('device_synthetic_a', 30, 120, 20);
      const second = sample('device_synthetic_b', 30.015, 120.015, 80);
      const ownerDeviceIds = new Set(['device_synthetic_a', 'device_synthetic_b']);
      const dataset = { context, ownerDeviceIds, samples: [first, second], positionSource: 'installation' };
      const metric = { key: 'pm25', unit: 'µg/m³' };
      const { createDeviceHeatmapOverlay, projectHeatmapData } = HeatmapEmbed;
      const projection = projectHeatmapData(context, dataset, metric);
      must(projection.data.length === 2 && projection.min === 20 && projection.max === 80, 'weighted-values');
      must(projection.data[0].lat === 30 && projection.data[0].lng === 120, 'coordinate-order');
      const unauthorized = sample('device_synthetic_outside', 30, 120, 50);
      const wrongScope = { ...first, context: { ...context, sessionEpoch: 2 } };
      const stale = { ...first, snapshot: { ...first.snapshot, stateFresh: false } };
      const unaccepted = { ...first, snapshot: { ...first.snapshot, manifestAccepted: false } };
      const invalid = sample('device_synthetic_a', 95, 120, 50);
      const badMetric = sample('device_synthetic_a', 30, 120, Number.NaN);
      const badUnit = sample('device_synthetic_a', 30, 120, 50, '°C');
      const stringValue = sample('device_synthetic_a', 30, 120, '50');
      const ambiguous = { ...first, snapshot: { ...first.snapshot, endpoints: [first.snapshot.endpoints[0], first.snapshot.endpoints[0]] } };
      for (const candidate of [unauthorized, wrongScope, stale, unaccepted, invalid, badMetric, badUnit, stringValue, ambiguous]) {
        must(projectHeatmapData(context, { ...dataset, samples: [candidate] }, metric).data.length === 0, 'filtered-record');
      }
      must(projectHeatmapData(context, { ...dataset, samples: [first, first] }, metric).data.length === 1, 'duplicate-device');
      must(projectHeatmapData(context, { ...dataset, context: { ...context, accountId: 'other' } }, metric).data.length === 0, 'dataset-account');
      const zero = sample('device_synthetic_a', 30, 120, 0);
      must(projectHeatmapData(context, { ...dataset, samples: [zero] }, metric).data[0].count === 0, 'keep-zero');

      const devicePoint = {
        ...first,
        reported: { logicalDeviceId: 'device_synthetic_a', source: 'device-gnss', coordinateSystem: 'WGS84',
          fresh: true, ageMillis: 0, capability: { codec: 'device-gnss-v1', endpointId: 8, manifestFingerprint: 'synthetic' },
          sample: { longitudeE7: 1200123456, latitudeE7: 300123456, horizontalAccuracyCm: 120,
            capturedAtUtcMillis: 1000, timeQuality: 1, ageMillisAtReceipt: 0, receivedAt: 1000 } },
      };
      const gnss = projectHeatmapData(context, { ...dataset, samples: [devicePoint], positionSource: 'device' }, metric);
      must(gnss.data[0].lng === 120.0123456 && gnss.data[0].lat === 30.0123456, 'gnss-wgs84-axis');
      const expiredPoint = { ...devicePoint, reported: { ...devicePoint.reported, fresh: false } };
      must(projectHeatmapData(context, { ...dataset, samples: [expiredPoint], positionSource: 'device' }, metric).data.length === 0, 'stale-gnss-filter');
      must(projectHeatmapData(context, { ...dataset, samples: [first], positionSource: 'device' }, metric).data.length === 0, 'no-location-source-fallback');

      const map = L.map('map', { zoomControl: false, attributionControl: false }).setView([30.006, 120.006], 13);
      const layers = [];
      let live = true;
      const factory = () => {
        const layer = new HeatmapOverlay({ radius: 0.05, maxOpacity: .6, scaleRadius: true, useLocalExtrema: true,
          latField: 'lat', lngField: 'lng', valueField: 'count' });
        layers.push(layer);
        return layer;
      };
      const session = createDeviceHeatmapOverlay(map, factory, context, () => live);
      must(session.update(dataset, metric) === 2, 'render-count');
      const pixels = () => {
        const canvas = document.querySelector('.heatmap-canvas');
        if (!canvas) return 0;
        const data = canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height).data;
        let count = 0;
        for (let index = 3; index < data.length; index += 4) if (data[index]) count++;
        return count;
      };
      const coloredPixels = pixels();
      must(coloredPixels > 0, 'real-canvas');
      await new Promise(resolve => requestAnimationFrame(resolve));
      map.panBy([18, 12], { animate: false });
      must(pixels() > 0, 'pan-redraw');
      map.setZoom(12, { animate: false });
      must(pixels() > 0, 'zoom-redraw');
      map.setZoom(1, { animate: false });
      must(pixels() > 0, 'minimum-zoom-radius');
      map.setZoom(12, { animate: false });
      const firstLayer = layers[0];

      let releaseOld;
      const pending = session.refresh(() => new Promise(resolve => { releaseOld = resolve; }), metric);
      must(!document.querySelector('.heatmap-canvas'), 'refresh-clears-old-layer');
      const changed = { ...dataset, samples: [zero, second] };
      must(await session.refresh(async () => changed, metric) === 2, 'fresh-refresh');
      releaseOld(dataset);
      must(await pending === 0, 'late-refresh-fenced');
      must(layers.length === 2 && !map.hasLayer(firstLayer), 'single-owner-layer');
      must(layers[1]._min === 0, 'metric-zero-resets-scale');
      must(layers[1]._heatmap.getData().data.some(point => point.value === 0), 'renderer-retains-real-zero');
      const metricChanged = { ...dataset, samples: [sample('device_synthetic_a', 30, 120, 12, '°C')] };
      const temperature = { key: 'pm25', unit: '°C' };
      must(session.update(metricChanged, temperature) === 1, 'unit-change');
      must(layers[2]._min === 12, 'new-unit-new-scale');
      must(session.update({ ...dataset, samples: [] }, metric) === 0 && !document.querySelector('.heatmap-canvas'), 'empty-clears');
      session.update(dataset, metric);
      let refreshFailed = false;
      try { await session.refresh(async () => { throw Error('synthetic-read-failed'); }, metric); }
      catch { refreshFailed = true; }
      must(refreshFailed && !document.querySelector('.heatmap-canvas'), 'failed-refresh-clears');
      session.update(dataset, metric);
      live = false;
      must(session.update(dataset, metric) === 0 && !document.querySelector('.heatmap-canvas'), 'account-change-clears');
      live = true;
      session.dispose();
      must(session.update(dataset, metric) === 0, 'dispose-stays-closed');
      // Guard the real canvas setters so a regression fails before Chromium
      // tries to allocate a 26k x 26k template on the test machine.
      const prototype = HTMLCanvasElement.prototype;
      const saved = new Map(['width', 'height'].map(key => [key, Object.getOwnPropertyDescriptor(prototype, key)]));
      const previousCenter = map.getCenter(), previousZoom = map.getZoom();
      const bounded = factory();
      const container = map.getContainer(), savedSize = container.style.cssText;
      let templateSize, mobileTemplateSize, mobileCoverage, zeroPixels, zeroAlpha, negativePixels;
      try {
        for (const [key, descriptor] of saved) {
          Object.defineProperty(prototype, key, { ...descriptor, set(value) {
            must(Number.isFinite(value) && value <= 1024, 'oversized-canvas-' + key);
            descriptor.set.call(this, value);
          } });
        }
        map.setView([30, 120], 18, { animate: false });
        bounded.addTo(map);
        bounded.setData(projectHeatmapData(context, { ...dataset, samples: [zero] }, metric));
        const templates = Object.values(bounded._heatmap._renderer._templates);
        must(map.getZoom() === 18 && templates.length === 1, 'maximum-zoom-template');
        templateSize = [templates[0].width, templates[0].height];
        must(templateSize.every(side => side === 256), 'maximum-zoom-radius');
        const allZero = bounded._heatmap.getData();
        must(allZero.data.length === 1 && allZero.data[0].value === 0
          && allZero.min === 0 && allZero.max === 1, 'all-zero-finite-scale');
        zeroPixels = pixels();
        const canvas = document.querySelector('.heatmap-canvas');
        zeroAlpha = canvas.getContext('2d').getImageData(canvas.width / 2, canvas.height / 2, 1, 1).data[3];
        must(zeroPixels > 0 && zeroAlpha > 0 && zeroAlpha <= 4, 'zero-does-not-render-as-peak');
        bounded.setData({ min: -8, max: 0, data: [
          { lat: 30, lng: 120, count: -8 }, { lat: 30, lng: 120.0004, count: -3 },
        ] });
        const negative = bounded._heatmap.getData();
        negativePixels = pixels();
        must(bounded._max === 0 && negative.min === -8 && negative.max === 0 && negativePixels > 0
          && negative.data.some(p => p.value === -8) && negative.data.some(p => p.value === -3),
          'negative-only-reads-retain-zero-upper-bound');
        bounded.cfg.useLocalExtrema = false;
        bounded.setData({ min: -8, max: -8, data: [{ lat: 30, lng: 120, count: -8 }] });
        const constant = bounded._heatmap.getData();
        must(constant.min === -8 && constant.max === 0 && pixels() > 0, 'constant-negative-finite-scale');

        // Exercise the same renderer after a real desktop-to-phone resize.
        bounded.cfg.useLocalExtrema = true;
        container.style.width = '414px';
        container.style.height = '376px';
        map.invalidateSize({ pan: false, animate: false });
        map.setView([30, 120], 18, { animate: false });
        bounded.setData({ min: 24, max: 80, data: [
          { lat: 30, lng: 119.9998, count: 24 },
          { lat: 30, lng: 120, count: 80 },
          { lat: 30, lng: 120.0002, count: 60 },
        ] });
        const small = bounded._heatmap._renderer._templates[96];
        mobileTemplateSize = [small.width, small.height];
        must(map.getZoom() === 18 && mobileTemplateSize.every(side => side === 192), 'mobile-zoom-radius');
        const { width, height } = canvas;
        must(width === 414 && height === 376, 'mobile-heatmap-canvas-size');
        const ctx = canvas.getContext('2d');
        const alpha = (x, y) => ctx.getImageData(x, y, 1, 1).data[3];
        mobileCoverage = pixels() / (width * height);
        must(mobileCoverage > 0 && mobileCoverage < .45 && alpha(207, 188) > 0
          && !alpha(0, 0) && !alpha(413, 0) && !alpha(0, 375) && !alpha(413, 375),
          'mobile-cluster-leaves-basemap-visible');
      } finally {
        for (const [key, descriptor] of saved) Object.defineProperty(prototype, key, descriptor);
        bounded.remove();
        container.style.cssText = savedSize;
        map.invalidateSize({ pan: false, animate: false });
        map.setView(previousCenter, previousZoom, { animate: false });
      }
      const finalSession = createDeviceHeatmapOverlay(map, factory, context, () => true);
      finalSession.update(dataset, metric);
      window.__heatmapScreenshotReady = { finalSession, map };
      return {
        points: projection.data.length, coordinatesMatch: true, gnssE7Mapping: true, invalidAndUnauthorizedFiltered: true,
        canvasColoredPixels: coloredPixels, panAndZoomRendered: true, minimumZoomRendered: true, staleRefreshDiscarded: true,
        zoom18TemplatePixels: templateSize, zeroPixels, zeroAlpha, negativePixels, constantNegativeScale: true,
        mobileZoom18TemplatePixels: mobileTemplateSize, mobileCoverage, mobileBasemapCornersVisible: true,
        zeroMinimumReset: true, zeroValuePreservedByRenderer: true, emptyMetricAndErrorCleared: true, accountAndDisposeCleared: true,
      };
    });
    await page.screenshot({ path: screenshotFile });
    await page.evaluate(() => { window.__heatmapScreenshotReady.finalSession.dispose(); window.__heatmapScreenshotReady.map.remove(); });
    assert.equal(report.externalRequests, 0);
    report.passed = true;
  } catch (error) {
    report.failure = { name: error.name, message: String(error.message).split('\n')[0].slice(0,500) };
    process.exitCode = 1;
  } finally {
    if (browser) await browser.close();
    report.browserClosed = true;
    fs.writeFileSync(reportFile, JSON.stringify(report, null, 2) + '\n');
    console.log(JSON.stringify(report));
  }
}
void verify();
