# Third-party notices

QueryCast includes software and data under their own licenses. The [license and attribution
collection](docs/third-party-licenses.txt) groups packages with identical notices. It covers the installed
runtime dependency tree for [this lockfile](bun.lock), including packages used only in particular builds.
It includes the upstream Apache Arrow and ECharts notices and the d3 terms supplied with ECharts.

## Bundled data and extensions

- Map boundaries, cities and country names come from [Natural Earth](https://www.naturalearthdata.com/about/terms-of-use/),
  version 5.1.2, in the public domain. The [map manifest](public/assets/maps/ne-5.1.2-1/manifest.json)
  records the layers and simplification used to produce these files.
- DuckDB-Wasm 1.29.0 runs local queries. The [JSON and Parquet extensions](public/assets/duckdb-extensions/manifest.json)
  target DuckDB 1.1.1. The collection includes the MIT licenses for [DuckDB](https://github.com/duckdb/duckdb/blob/v1.1.1/LICENSE)
  and [DuckDB-Wasm](https://github.com/duckdb/duckdb-wasm/blob/5cf0ddc70dbb4a4c7273d106b117974217c2aed0/LICENSE).

- The server runs view links' queries with [DuckDB](https://github.com/duckdb/duckdb/blob/v2.0.1/LICENSE) 2.0.1 through
  `@duckdb/node-api`, both under the MIT license in the collection.

## Compiled releases

Download the core license and notices alongside the executable from the same release. In the Docker image,
find them in `/usr/share/doc/querycast/`. The running server serves `/LICENSE.txt`, `/third-party-licenses.txt`
and, in official standalone builds, `/bun-notices.txt`.

Standalone executables include the Bun runtime. Its [Bun 1.4.0 licensing notes](docs/bun-notices.txt)
cover JavaScriptCore, relinking and additional dependencies. Container images also include operating system packages.
Check the exact runtime and base image used for a release separately from the JavaScript dependency list.
See the [release guide](docs/operations/01_release.md).
