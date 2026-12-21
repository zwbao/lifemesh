# LifeMesh Bio Sidecar

Local Python 3.12 worker for the LifeMesh DeepSeek Harness plugins. It speaks
JSON-RPC 2.0 over NDJSON on a `0600` Unix domain socket and never receives raw
file bytes: every file-consuming method gets a loopback range-proxy URL plus a
one-time bearer token, and streams only the byte ranges it needs, decrypting
`.lmenc` chunks in memory (docs/05 §3, docs/01 §4.2.2).

Modules: `rpc_server.py` (transport + dispatch), `remote.py` (range-proxy file
object), `omics.py` (format/reference detection, VCF slicing, encrypted TileDB
indexing, liftover, QC), `provenance.py` (PDF signatures, VCF authenticity),
`ocr.py`, `pii.py` (Presidio), `research.py` (PharmCAT/OpenCRAVAT/PGS/PyMC),
`dp.py` (OpenDP).

The Node side builds an isolated venv automatically with `uv` (see
`packages/dsh-health-core/src/sidecar/manager.ts`).
