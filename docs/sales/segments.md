# Segments and target accounts (internal)

Internal sales notes. **Not linked from the site.** The public home page shows buyer *types* only
(`BUYERS` in `apps/gateway/src/routes/site.ts`). A named company on a public page reads as an
endorsement. A name moves onto the site only with that company's written permission (a pilot or
customer quote).

Every company below is a **target**, not a customer, and has not been contacted by us unless the
"Status" column says so. Check each fit before outreach: the reasons are from public information and
are hypotheses.

## How we pitch, in one line per segment

| Segment | Product on the site | What they buy | The number we move |
|---|---|---|---|
| Industrial flexible load (lead) | Grid carbon + TwinCAT library, live demo at `/demo/twincat` | Forecast + price per refresh, from the PLC | kg CO2 per shifted run, with a signed receipt per purchase |
| Maritime | Maritime intelligence | Vessel tracks, anchorage queues, dark-vessel anomalies | Hours of queue visibility before a quote or a cargo call |
| Trading | Trading feed | Point-in-time GB power series, prices, live stream | Backtests without look-ahead; cost per call vs a yearly licence |
| Data-centre sites | Site intelligence | Per-site carbon window, flood, water, heat reuse, as of any date | Dated evidence for a sustainability audit; site-selection risk |

## Claims we make, and claims we do not

- **We say:** "a signed, timestamped receipt for every purchase, anchored on Base, issued by our
  ERC-8004 agent identity"; "evidence for Scope 2 reporting under the GHG Protocol and ESRS E1".
- **We do not say:** "CSRD compliant", "ISO 50001 certified", or "ERC-8004 receipts" as if
  ERC-8004 defined a receipt. ERC-8004 defines agent identity, reputation and validation; the
  receipt is ours, signed by that identity.
- **Forecast vs actual:** a purchase receipt proves what data the controller bought and when. It does
  not prove the CO2 of the run. That needs metered kWh (Beckhoff EL34xx power terminals on EtherCAT)
  and the outturn intensity for the slots the load ran: not built yet.
- **TwinCAT and EtherCAT:** the library runs on TwinCAT 3 and buys data over HTTPS (TF6760 IoT
  HTTPS/REST). It switches loads through the site's existing EtherCAT I/O. EtherCAT is not the data
  path.

## Industrial flexible load (lead segment)

Fit: a TwinCAT or other IPC-controlled site with a load that can move by hours (chillers with
thermal store, compressors, batch heating, EV fleet charging, pumping).

| Company | Why it might fit | Status |
|---|---|---|
| Müller UK & Ireland | Dairy chilling and cold storage | target |
| Arla Foods UK | Dairy processing, refrigeration load | target |
| Britvic (Carlsberg Britvic) | Bottling lines, compressed air, chilling | target |
| Tate & Lyle | Batch heating and drying | target |
| Thames Water | Pumping schedules with storage slack | target |
| Lineage (UK cold stores) | Cold store pre-cooling | target |

## Maritime

Fit: a team that prices or trades on where ships are and how long they wait.

| Company | Why it might fit | Status |
|---|---|---|
| NorthStandard | P&I insurer: voyage and dark-vessel risk | target |
| UK P&I Club | P&I insurer | target |
| Gard | Marine insurer | target |
| Associated British Ports | Port congestion and anchorage queues | target |
| Trafigura | Commodities: tanker queues as a supply signal | target |
| Vitol | Commodities: tanker queues as a supply signal | target |

## Trading

Fit: a GB power desk or an AI trading agent that needs point-in-time data for backtests and the
latest imbalance price live.

| Company | Why it might fit | Status |
|---|---|---|
| Octopus Energy (Kraken) | Flex trading and battery optimisation | target |
| Habitat Energy | Battery trading on GB markets | target |
| Flexitricity | Demand-side flexibility aggregator | target |
| Limejump (Shell) | Virtual power plant, balancing | target |
| Arenko | Battery optimisation software | target |
| Zenobē | Battery storage operator | target |

## Data-centre sites

Fit: an operator or site-selection team with sites in our list (Slough, Docklands, Hayes) that
needs dated, citable evidence on carbon, flood, water and heat reuse.

| Company | Why it might fit | Status |
|---|---|---|
| Equinix (LD campus, Slough) | Sites already in our list | target |
| Virtus Data Centres | Slough and Hayes campuses | target |
| Ark Data Centres | Hyperscale campuses, heat reuse questions | target |
| Kao Data | Harlow campus; sustainability-led pitch | target |
| Digital Realty (Docklands) | Sites already in our list | target |
| Iron Mountain Data Centers | Slough sites | target |

## Updating this file

When a target becomes a pilot, set Status to `pilot (contact, date)`. When a pilot gives written
permission to be named, add their buyer line to `BUYERS` in `site.ts` and update the "names no
company" test in `apps/gateway/test/platform/site.test.ts` with the permitted name.
