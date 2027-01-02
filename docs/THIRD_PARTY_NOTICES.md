# Third-party software in the container image

The image built by the `Dockerfile` carries, besides this server (GPL-3.0-or-later), software written by others under its own licences. This file is generated from `package-lock.json` and the `Dockerfile`.

## In the base of the image

- Node.js, from the official image `node:25-bookworm-slim` (MIT, with the licences of what it bundles in `/usr/local/LICENSE`).
- FFmpeg, the build of the Debian package `ffmpeg` of that image's distribution (GPL-2.0-or-later, as Debian configures it). Its source is the Debian source package of the same version (`apt-get source ffmpeg`); its licence text is in `/usr/share/doc/ffmpeg/copyright`.
- The other Debian packages of the image, each with its licence in `/usr/share/doc/<package>/copyright`.

## npm packages

The licence text of each one is in its folder under `/app/node_modules`.

| Package | Version | Licence |
| --- | --- | --- |
| @babel/runtime | 7.29.7 | MIT |
| @types/node | 26.6.11 | MIT |
| @types/readable-stream | 4.0.24 | MIT |
| @types/ws | 8.18.2 | MIT |
| abort-controller | 3.0.0 | MIT |
| accepts | 2.0.0 | MIT |
| base64-js | 1.5.1 | MIT |
| bl | 6.1.6 | MIT |
| body-parser | 2.4.0 | MIT |
| broker-factory | 3.1.15 | MIT |
| buffer | 6.0.3 | MIT |
| buffer-from | 1.1.2 | MIT |
| bytes | 3.1.2 | MIT |
| call-bind-apply-helpers | 1.0.2 | MIT |
| call-bound | 1.0.4 | MIT |
| commist | 3.2.0 | MIT |
| concat-stream | 2.0.0 | MIT |
| content-disposition | 2.0.1 | MIT |
| content-type | 2.1.0 | MIT |
| cookie | 0.7.9 | MIT |
| cookie-signature | 1.2.2 | MIT |
| cors | 2.8.6 | MIT |
| debug | 4.4.3 | MIT |
| depd | 2.0.0 | MIT |
| dunder-proto | 1.0.1 | MIT |
| ee-first | 1.1.1 | MIT |
| encodeurl | 2.0.0 | MIT |
| es-define-property | 1.0.1 | MIT |
| es-errors | 1.3.0 | MIT |
| es-object-atoms | 1.1.2 | MIT |
| escape-html | 1.0.3 | MIT |
| etag | 1.8.1 | MIT |
| event-target-shim | 5.0.1 | MIT |
| events | 3.3.0 | MIT |
| express | 5.3.0 | MIT |
| express-rate-limit | 8.7.5 | MIT |
| fast-unique-numbers | 9.0.27 | MIT |
| finalhandler | 2.1.1 | MIT |
| forwarded | 0.5.1 | MIT |
| fresh | 2.0.0 | MIT |
| function-bind | 1.1.2 | MIT |
| get-intrinsic | 1.3.0 | MIT |
| get-proto | 1.0.1 | MIT |
| gopd | 1.2.0 | MIT |
| has-symbols | 1.1.0 | MIT |
| hasown | 2.0.4 | MIT |
| help-me | 5.0.0 | MIT |
| http-errors | 2.0.1 | MIT |
| iconv-lite | 0.7.9 | MIT |
| ieee754 | 1.2.1 | BSD-3-Clause |
| inherits | 2.0.4 | ISC |
| ip-address | 10.7.5 | MIT |
| ipaddr.js | 1.9.1 | MIT |
| is-promise | 4.0.0 | MIT |
| lru-cache | 10.4.3 | ISC |
| math-intrinsics | 1.1.0 | MIT |
| media-typer | 1.1.1 | MIT |
| merge-descriptors | 2.0.0 | MIT |
| mime-db | 1.54.0 | MIT |
| mime-types | 3.0.2 | MIT |
| minimist | 1.2.8 | MIT |
| mqtt | 5.16.1 | MIT |
| mqtt-packet | 9.0.2 | MIT |
| ms | 2.1.3 | MIT |
| negotiator | 1.1.0 | MIT |
| object-assign | 4.1.1 | MIT |
| object-inspect | 1.13.4 | MIT |
| on-finished | 2.4.1 | MIT |
| once | 1.4.0 | ISC |
| parseurl | 1.3.3 | MIT |
| path-to-regexp | 8.4.2 | MIT |
| process | 0.11.10 | MIT |
| process-nextick-args | 2.0.1 | MIT |
| proxy-addr | 2.0.8 | MIT |
| qs | 6.17.1 | BSD-3-Clause |
| range-parser | 1.3.0 | MIT |
| raw-body | 3.0.2 | MIT |
| readable-stream | 3.6.2 | MIT |
| readable-stream | 4.7.0 | MIT |
| rfdc | 1.4.1 | MIT |
| router | 2.2.0 | MIT |
| safe-buffer | 5.2.1 | MIT |
| safer-buffer | 2.1.2 | MIT |
| send | 1.2.1 | MIT |
| serve-static | 2.2.1 | MIT |
| setprototypeof | 1.2.0 | ISC |
| side-channel | 1.1.1 | MIT |
| side-channel-list | 1.0.1 | MIT |
| side-channel-map | 1.0.1 | MIT |
| side-channel-weakmap | 1.0.2 | MIT |
| smart-buffer | 4.2.0 | MIT |
| socks | 2.8.10 | MIT |
| split2 | 4.2.0 | ISC |
| statuses | 2.0.2 | MIT |
| string_decoder | 1.3.0 | MIT |
| toidentifier | 1.0.1 | MIT |
| tslib | 2.8.1 | 0BSD |
| type-is | 2.1.0 | MIT |
| typedarray | 0.0.6 | MIT |
| undici-types | 8.9.0 | MIT |
| unpipe | 1.0.0 | MIT |
| util-deprecate | 1.0.2 | MIT |
| vary | 1.1.2 | MIT |
| worker-factory | 7.0.50 | MIT |
| worker-timers | 8.0.34 | MIT |
| worker-timers-broker | 8.0.18 | MIT |
| worker-timers-worker | 9.0.15 | MIT |
| wrappy | 1.0.2 | ISC |
| ws | 8.23.4 | MIT |
