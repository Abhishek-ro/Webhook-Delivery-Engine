## Results

Load tested on a single laptop with k6, baseline run at 2,000 VUs. Full methodology in [LOADTEST.md](LOADTEST.md).

| Metric | Result |
|---|---|
| Events accepted | 66,484 (the rest got 429 backpressure by design) |
| Delivered (`DELIVERED` rows in Postgres) | 66,485, nothing lost |
| Delivery lag (ingest to delivered) | p50 373 ms, p95 1.49 s |
| Ingest latency | p95 10.86 s at 2,000 VUs (single laptop, saturates below 100 VUs) |
| Sustained throughput | ~70 accepted events/sec |
