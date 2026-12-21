# qrcode-generator 1.4.4

Vendored copy of `qrcode-generator@1.4.4` (Kazuhiko Arase, MIT licence — the licence header is at the top of
`qrcode.js`). It is the only third-party code in the LifeMesh web app: the SMART Health Link QR codes of the
就医分享 / Ledger workspaces are drawn with it. It is loaded as a classic script and exposes `window.qrcode`.

- Source: https://www.npmjs.com/package/qrcode-generator/v/1.4.4 (`npm pack qrcode-generator@1.4.4`)
- sha256 (qrcode.js): 18ae399f81182bc9de916e9c77b195df20cc58d6f2d55a62b085a299f1bf1780

To upgrade: download the new tarball into an empty directory, compare the diff, copy `qrcode.js` and
`qrcode.d.ts` over and update the hash above.
