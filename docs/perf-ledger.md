# Performance ledger

| Date (UTC) | Commit | Load | Subsystem | Metric | Baseline | New | Delta % | Verdict | Notes |
|---|---|---|---|---|---:|---:|---:|---|---|
| 2026-12-24 | 5bf711abc | 23.74/23.19/28.75 | rw_cache | 200k lookups ms | 2560.393 | 459.263 | -82.06% | KEEP (synthetic only) | CPU 20; 8192 synthetic keys; checksum 810959200; ABBAABBA |
| 2026-12-24 | 5bf711abc | 23.74/23.19/28.75 | rw_cache | 200k lookups ms | 2585.786 | 546.409 | -78.87% | KEEP (synthetic only) | CPU 20; 8192 synthetic keys; checksum 810959200; ABBAABBA |
| 2026-12-24 | 5bf711abc | 23.74/23.19/28.75 | rw_cache | 200k lookups ms | 2694.716 | 426.853 | -84.16% | KEEP (synthetic only) | CPU 20; 8192 synthetic keys; checksum 810959200; ABBAABBA |
| 2026-12-24 | 5bf711abc | 23.74/23.19/28.75 | rw_cache | 200k lookups ms | 2627.846 | 419.619 | -84.03% | KEEP (synthetic only) | CPU 20; 8192 synthetic keys; checksum 810959200; ABBAABBA |
| 2026-12-24 | 5bf711abc | 43.07/27.29/29.84 | rw_cache | 200k lookups ms | 2451.429 | 663.571 | -72.93% | KEEP | CPU 20; 8192 SHA-256 URL keys; checksum 810959200; ABBAABBA |
| 2026-12-24 | 5bf711abc | 43.07/27.29/29.84 | rw_cache | 200k lookups ms | 2493.3 | 712.798 | -71.41% | KEEP | CPU 20; 8192 SHA-256 URL keys; checksum 810959200; ABBAABBA |
| 2026-12-24 | 5bf711abc | 43.07/27.29/29.84 | rw_cache | 200k lookups ms | 2453.625 | 605.355 | -75.33% | KEEP | CPU 20; 8192 SHA-256 URL keys; checksum 810959200; ABBAABBA |
| 2026-12-24 | 5bf711abc | 43.07/27.29/29.84 | rw_cache | 200k lookups ms | 2447.456 | 666.676 | -72.76% | KEEP | CPU 20; 8192 SHA-256 URL keys; checksum 810959200; ABBAABBA |
| 2026-12-24 | 5bf711abc | 42.78/35.31/29.08 | rw_cache | 100k hits, 64 entries ms | 9.122 | 3.375 | -63.00% | KEEP | CPU 20; realistic SHA-256 URL keys; ABBA; checksum 3249968 |
| 2026-12-24 | 5bf711abc | 42.78/35.31/29.08 | rw_cache | 100k hits, 256 entries ms | 53.846 | 13.172 | -75.54% | KEEP | CPU 20; realistic SHA-256 URL keys; ABBA; checksum 16099872 |
| 2026-12-24 | 5bf711abc | 42.78/35.31/29.08 | rw_cache | 100k hits, 1024 entries ms | 153.688 | 49.092 | -68.06% | KEEP | CPU 20; realistic SHA-256 URL keys; ABBA; checksum 67342096 |
| 2026-12-24 | 5bf711abc | 42.78/35.31/29.08 | rw_cache | 100k hits, 8192 entries ms | 1443.700 | 263.830 | -81.73% | KEEP | CPU 20; realistic SHA-256 URL keys; ABBA; checksum 476883968 |
| 2026-12-24 | 5bf711abc | 42.78/35.31/29.08 | rw_cache | 100k hits, 64 entries ms | 10.405 | 1.545 | -85.15% | KEEP | CPU 20; realistic SHA-256 URL keys; ABBA; checksum 3249968 |
| 2026-12-24 | 5bf711abc | 42.78/35.31/29.08 | rw_cache | 100k hits, 256 entries ms | 38.315 | 13.850 | -63.85% | KEEP | CPU 20; realistic SHA-256 URL keys; ABBA; checksum 16099872 |
| 2026-12-24 | 5bf711abc | 42.78/35.31/29.08 | rw_cache | 100k hits, 1024 entries ms | 157.046 | 63.109 | -59.82% | KEEP | CPU 20; realistic SHA-256 URL keys; ABBA; checksum 67342096 |
| 2026-12-24 | 5bf711abc | 42.78/35.31/29.08 | rw_cache | 100k hits, 8192 entries ms | 1210.215 | 294.909 | -75.63% | KEEP | CPU 20; realistic SHA-256 URL keys; ABBA; checksum 476883968 |
| 2026-12-24 | 5bf711abc | 42.78/35.31/29.08 | rw_cache | 100k hits, 64 entries ms | 10.208 | 1.529 | -85.02% | KEEP | CPU 20; realistic SHA-256 URL keys; ABBA; checksum 3249968 |
| 2026-12-24 | 5bf711abc | 42.78/35.31/29.08 | rw_cache | 100k hits, 256 entries ms | 39.170 | 6.280 | -83.97% | KEEP | CPU 20; realistic SHA-256 URL keys; ABBA; checksum 16099872 |
| 2026-12-24 | 5bf711abc | 42.78/35.31/29.08 | rw_cache | 100k hits, 1024 entries ms | 152.820 | 28.880 | -81.10% | KEEP | CPU 20; realistic SHA-256 URL keys; ABBA; checksum 67342096 |
| 2026-12-24 | 5bf711abc | 42.78/35.31/29.08 | rw_cache | 100k hits, 8192 entries ms | 1163.778 | 291.046 | -74.99% | KEEP | CPU 20; realistic SHA-256 URL keys; ABBA; checksum 476883968 |
| 2026-12-24 | 5bf711abc | 42.78/35.31/29.08 | rw_cache | 100k hits, 64 entries ms | 11.319 | 1.691 | -85.06% | KEEP | CPU 20; realistic SHA-256 URL keys; ABBA; checksum 3249968 |
| 2026-12-24 | 5bf711abc | 42.78/35.31/29.08 | rw_cache | 100k hits, 256 entries ms | 42.881 | 6.552 | -84.72% | KEEP | CPU 20; realistic SHA-256 URL keys; ABBA; checksum 16099872 |
| 2026-12-24 | 5bf711abc | 42.78/35.31/29.08 | rw_cache | 100k hits, 1024 entries ms | 175.900 | 31.383 | -82.16% | KEEP | CPU 20; realistic SHA-256 URL keys; ABBA; checksum 67342096 |
| 2026-12-24 | 5bf711abc | 42.78/35.31/29.08 | rw_cache | 100k hits, 8192 entries ms | 1267.380 | 282.540 | -77.71% | KEEP | CPU 20; realistic SHA-256 URL keys; ABBA; checksum 476883968 |
| 2026-12-24 | 390f4e8da | 48.99/37.67/30.07 | rw_cache | 100k misses, 64 entries ms (median) | 60.702 | 47.446 | -21.84% | KEEP | CPU 20; SHA-256 URL keys; 4 rotated runs; checksum 0 |
| 2026-12-24 | 390f4e8da | 48.99/37.67/30.07 | rw_cache | 100k misses, 256 entries ms (median) | 124.145 | 58.237 | -53.10% | KEEP | CPU 20; SHA-256 URL keys; 4 rotated runs; checksum 0 |
| 2026-12-24 | 390f4e8da | 48.99/37.67/30.07 | rw_cache | 100k misses, 1024 entries ms (median) | 317.675 | 138.527 | -56.39% | KEEP | CPU 20; SHA-256 URL keys; 4 rotated runs; checksum 0 |
| 2026-12-24 | 390f4e8da | 48.99/37.67/30.07 | rw_cache | 100k misses, 8192 entries ms (median) | 2072.600 | 685.679 | -66.91% | KEEP | CPU 20; SHA-256 URL keys; 4 rotated runs; checksum 0 |
