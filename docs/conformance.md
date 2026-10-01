# CMCD conformance fixture

`dev/conformance/cmcd/records.json` pins how CMCD v2 (CTA-5004-B) reports carried on MSF Event Timeline tracks
(draft-wilaw-moq-cmcd-event-timeline-00) are validated. Every receiver loads it, so all of them
accept and drop exactly the same values: `packages/cmcd` (`src/`) and the collector
(`apps/collector/src/record.rs`).

| Section     | Asserted by every receiver                                                  |
| ----------- | --------------------------------------------------------------------------- |
| `keys`      | the allowed keys and their CTA-5004-B value type, no more and no fewer      |
| `tokens`    | the accepted tokens for `e`, `sta`, `st` and the `ot` object-type parameter |
| `maxLength` | string keys with a maximum length                                           |
| `values`    | one key/value pair each: `valid` says whether a receiver keeps it           |
| `versions`  | whether a record with this `data` is processed at all (only `v` = 2 is)     |
| `payloads`  | whole documents: which records are kept (index rules) and with which keys   |

Integers follow the SFV range (RFC 8941 §3.3.1): at most 15 digits, so `-999999999999999` to
`999999999999999`; a number or digit string outside it is dropped by both receivers.

Change a rule here first, citing the spec, then fix whichever receiver fails.

Known divergence: a number outside the double range (e.g. `1e400`) makes the collector reject
the whole payload (`serde_json` refuses it), while JavaScript parses it as `Infinity` and drops
only that key. Aligning them would need `serde_json`'s `arbitrary_precision` feature
workspace-wide.
