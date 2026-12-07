# Server raster fonts: provenance

These TrueType files are used only by `apps/server/src/render/card-png.ts` to rasterise share cards with resvg
(`loadSystemFonts: false`; the runtime image has no usable system fonts). They are bundled unmodified, except
Fraunces, which is a static instance generated from the upstream variable font (see below). All files are licensed
under the SIL Open Font License 1.1; the licence and copyright notices are in `OFL.txt`.

| File | Source | Version | sha256 |
|---|---|---|---|
| IBMPlexSans-Regular.ttf | https://github.com/IBM/plex/releases/download/%40ibm%2Fplex-sans%401.3.6/ibm-plex-sans.zip (`fonts/complete/ttf/`) | @ibm/plex-sans 1.3.6 | b47ebd72b5ce53b60f909033ff84d6fc12358cc147e2981f8c321ad3f36246b6 |
| IBMPlexSans-Medium.ttf | same archive | @ibm/plex-sans 1.3.6 | a494d5a69fa094f7071a9ffbc98e86c85337d1a29f3fc1ff7c2e1c46161ddf27 |
| IBMPlexSans-SemiBold.ttf | same archive | @ibm/plex-sans 1.3.6 | c51119b25f4a296da2b66edf3201b9aa1735091ed7efc1fca0313346f3851a4d |
| IBMPlexMono-Regular.ttf | https://github.com/IBM/plex/releases/download/%40ibm%2Fplex-mono%402.5.0/ibm-plex-mono.zip (`fonts/complete/ttf/`) | @ibm/plex-mono 2.5.0 | 7c6fbddca4b700be918f5f6183d9bd4464fa427fe435f0b480d77fe2bb8c5a43 |
| IBMPlexMono-Medium.ttf | same archive | @ibm/plex-mono 2.5.0 | 98fbd727aae340b236955879dabed4d991aac9e8e90b3b2a67ce4a59221cc97c |
| IBMPlexMono-SemiBold.ttf | same archive | @ibm/plex-mono 2.5.0 | f04d7c488ddf7d1fa99f2574efc3406ea4cbe17bb1af3a1ab960f84d0c96a172 |
| Fraunces-SemiBold.ttf | static instance of https://github.com/google/fonts/blob/main/ofl/fraunces/Fraunces%5BSOFT%2CWONK%2Copsz%2Cwght%5D.ttf | Fraunces 1.000 (google/fonts commit 4024282d9b0cffcdb8e3024560862746178d741f) | a50fd68c6618caf82966bf78ca0bb3f225038eb48b19b29ebf1e1a57bb20251c |
| OFL.txt | IBM Plex `LICENSE.txt` from the archives above, followed by https://github.com/google/fonts/blob/main/ofl/fraunces/OFL.txt | | |

Archive checksums (sha256): `ibm-plex-sans.zip` a52bd405930040a6bfdb5c8aff67f1b7205538999986e2186d8f8895ca6a5de1,
`ibm-plex-mono.zip` 6d23f01257663d8cc49a0d64c22ced630b79e0e2a0ac08a0da86e9a38bbc481c, Fraunces variable font
177ff6c0f14e5550a3c624247cd1189611d4eb65d000b14944c63d967958abbb.

## Fraunces static instance

google/fonts ships Fraunces only as a variable font, and the resvg build used here renders a variable font at its
default instance. The SemiBold file was produced once with fontTools 4.69.1 (MIT), at the axis values of the
`@fontsource/fraunces` 600 static the web app loads (wght 600, opsz 14, SOFT 0, WONK 0; its outlines and advances match
this instance), so the raster card has the same weight and width as the card in the browser:

```python
from fontTools.ttLib import TTFont
from fontTools.varLib import instancer
f = instancer.instantiateVariableFont(TTFont('Fraunces[SOFT,WONK,opsz,wght].ttf'),
                                      {'wght': 600, 'opsz': 14, 'SOFT': 0, 'WONK': 0}, static=True)
n = f['name']
for nid in (1, 2, 3, 4, 6, 16, 17, 25):
    n.removeNames(nameID=nid)
for nid, s in ((1, 'Fraunces SemiBold'), (2, 'Regular'), (3, 'Fraunces-SemiBold'), (4, 'Fraunces SemiBold'),
               (6, 'Fraunces-SemiBold'), (16, 'Fraunces'), (17, 'SemiBold')):
    n.setName(s, nid, 3, 1, 0x409)
    n.setName(s, nid, 1, 0, 0)
f.save('Fraunces-SemiBold.ttf')
```

(`varLib.instancer --update-name-table` cannot be used at opsz 14: the font's STAT table has no axis value there.)
An earlier copy was instanced at opsz 72, a display-size cut that is narrower and visibly lighter than the web face.
The instance keeps the typographic family name `Fraunces` (name ID 16), which is what share-card SVGs reference.
Under the OFL this is a Modified Version only in the sense of an instance of the same font; the Reserved Font Name
rules do not apply because Fraunces declares no Reserved Font Name.
