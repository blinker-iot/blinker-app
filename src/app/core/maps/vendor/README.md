# Blinker legacy heatmap

Vendored from the user's original `6APP/blinker-app` implementation (Git
`61caebd378e0dba7d90346f4a2d3d9a0f6f3322d`). The files are bundled locally.
Trailing whitespace has been removed from the JavaScript sources.

- `heatmap.js`: heatmap.js 2.0.5 `build/heatmap.js`, with two compatibility fixes:
  retain numeric zero instead of applying the original `value || 1` fallback;
  omit the redundant assignment to readonly `ImageData.data` after mutating
  its array, so the renderer also works in the Angular bundle's strict mode.
- `leaflet-heatmap.js` uses leaflet-heatmap 1.0.0 with a local CommonJS import
  of `./heatmap.js`. We preserve the default color gradient, maximum opacity
  of 0.6 and scaled GIS radius of 0.05 with a minimum of one pixel. We cap
  the radius at 96 px when the map's shorter side is below 512 px and 128 px
  otherwise. This changes the original scale from zoom 11 on small maps and
  zoom 12 on larger ones. It keeps roads and labels visible around clusters
  and bounds the two largest Canvas templates to 192 × 192 and 256 × 256.
  `tools/verify-heatmap-embed.cjs` checks actual templates at zoom 18 and
  confirms the corners stay transparent in a 414 × 376 mobile cluster view.
  A zero minimum or maximum replaces the previous bound. All-zero views use
  a 0–1 scale and constant negative readings retain zero as the upper bound.
  The renderer keeps the actual sample values and the original palette.

Both are Patrick Wied's MIT licensed code. The original overlay also offers
Beerware as an alternative; this project uses MIT. See `heatmap.LICENSE` and
the distributed `public/licenses/blinker-legacy-heatmap.txt` notice.

Leaflet remains the application's existing 1.9.4 dependency. Its BSD notice
is distributed at `public/licenses/leaflet-1.9.4.txt`. The wrapper uses
the original radius/opacity/field options; ownership, WGS84 projection and
clear-on-scope-change are implemented outside the third-party sources.

## MarkerCluster

`leaflet.markercluster.js` is the original `leaflet.markercluster` 1.5.3
(`1.5.3+master.e5124b2`) `dist/leaflet.markercluster-src.js` from the same
local dependency tree. Original SHA-256:
`6837513658e18b26349b62fceb041ea917da7a496509133edc39abcc8f173c8c`.
The clustering factory body is unchanged. Its UMD/global loader is replaced
by an explicit factory receiving this application's Leaflet constructors,
with a shallow namespace copy and one initialization per Marker constructor.
The mature plugin's normal Marker prototype extensions remain in place.
No clustering algorithm is reimplemented.

`MarkerCluster.css`, `MarkerCluster.Default.css` and `markercluster.LICENSE`
are unchanged. Only base CSS is loaded; V2 cluster icon colors come from the
map component. The MIT notice is also distributed at
`public/licenses/leaflet-markercluster-1.5.3.txt`.
