import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  buildProfileKey,
  computeBackwardSchedule,
  type LegProfileSnapshot
} from "@transmitracker/core";
import {
  classifyTransitSystem,
  comparePatternCandidates,
  extractLegProfilesFromGtfsZip,
  extractRiderCodes,
  parseCsvLine,
  parseGtfsZip
} from "./parser.js";
import { writeTestZipFile } from "./zipTestHelper.js";

describe("GTFS streaming parser and profile aggregator (US-006)", () => {
  it("parses RFC-4180 CSV lines with quoted commas, escaped quotes, and CRLF", () => {
    const parsed = parseCsvLine(
      'R1,"Calle 72, ""Av. Caracas""","Portal Norte",4.6584,-74.0628,\r'
    );
    assert.deepEqual(parsed, [
      "R1",
      'Calle 72, "Av. Caracas"',
      "Portal Norte",
      "4.6584",
      "-74.0628",
      ""
    ]);
  });

  it("normalizes paired Bogota zonal codes into rider_codes without splitting non-paired codes", () => {
    assert.deepEqual(extractRiderCodes("HK635", "Usme - Fontibon"), [
      "HK635",
      "H635",
      "K635"
    ]);
    assert.deepEqual(extractRiderCodes("hk635", "Ruta HK635 (H635 - K635)"), [
      "HK635",
      "H635",
      "K635"
    ]);
    assert.deepEqual(extractRiderCodes("SE14", "Diana Turbay - Engativa"), ["SE14"]);
    assert.deepEqual(extractRiderCodes("18-3", "Alimentador AutoNorte"), ["18-3"]);
    assert.deepEqual(extractRiderCodes("C25", "Portal Suba"), ["C25"]);
  });

  it("deterministically classifies all 7 Bogota transit subsystems with safe fallback", () => {
    assert.equal(
      classifyTransitSystem({ routeType: "3", shortName: "B11", routeDesc: "Troncal" }),
      "troncal"
    );
    assert.equal(
      classifyTransitSystem({ routeType: "3", shortName: "C25", routeColor: "E30613" }),
      "troncal"
    );
    assert.equal(
      classifyTransitSystem({ routeType: "3", shortName: "C25", routeDesc: "Zonal Urbano" }),
      "zonal_urbano"
    );
    assert.equal(
      classifyTransitSystem({ routeType: "3", shortName: "HK635" }),
      "zonal_urbano"
    );
    assert.equal(
      classifyTransitSystem({ routeType: "3", shortName: "12-1", routeDesc: "Complementario" }),
      "zonal_complementario"
    );
    assert.equal(
      classifyTransitSystem({ routeType: "3", shortName: "SE14" }),
      "zonal_especial"
    );
    assert.equal(
      classifyTransitSystem({ routeType: "3", shortName: "18-3" }),
      "alimentador"
    );
    assert.equal(
      classifyTransitSystem({ routeType: "3", shortName: "M86", routeDesc: "Servicio Dual" }),
      "dual"
    );
    assert.equal(
      classifyTransitSystem({ routeType: "6", shortName: "T", longName: "TransMiCable Ciudad Bolivar" }),
      "transmicable"
    );
    assert.equal(
      classifyTransitSystem({ routeType: "3", shortName: "UNKNOWN-ROUTE" }),
      "zonal_urbano"
    );
  });

  it("streams ZIP entries in two passes handling collisions, extended times, frequencies, patterns, and holiday inactivity", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "transmitracker-parser-"));
    try {
      const zipPath = path.join(tmpDir, "synthetic-gtfs.zip");

      const routesCsv = [
        "\uFEFFroute_id,route_short_name,route_long_name,route_desc,route_type,route_color",
        'R-B11,B11,"Portal Sur - Terminal",Troncal,3,E30613',
        'R-C25-T,C25,"Portal Suba - Portal 20 de Julio",Troncal,3,E30613',
        'R-C25-Z,C25,"Suba - Engativa",Zonal Urbano,3,005DA9',
        'R-HK635,HK635,"Usme - Fontibon, Calle 26",Zonal Urbano,3,005DA9',
        'R-CABLE,T,"Portal Tunal - Mirador del Paraiso",TransMiCable,6,00A651',
        'R-NOISE,A900,"Unrequested Route",Zonal Urbano,3,005DA9'
      ].join("\r\n");

      const stopsCsv = [
        "stop_id,stop_code,stop_name,stop_lat,stop_lon,parent_station",
        'S1,1001,"Portal Sur",4.5975,-74.1695,',
        'S2,1002,"General Santander",4.6021,-74.1422,',
        'S3,1003,"Calle 72, Av. Caracas",4.6584,-74.0628,P-72',
        'S4,2001,"Portal Tunal",4.5685,-74.1394,',
        'S5,2002,"Mirador del Paraiso",4.5521,-74.1632,'
      ].join("\n");

      // SVC-WK-SAT runs Monday-Saturday (NOT Sunday/Holiday) -> B11 inactive on sunday_holiday
      // SVC-ALL runs every day -> TransMiCable
      // SVC-NIGHT runs via calendar_dates.txt fallback only (not listed in calendar.txt)
      const calendarCsv = [
        "service_id,monday,tuesday,wednesday,thursday,friday,saturday,sunday,start_date,end_date",
        "SVC-WK-SAT,1,1,1,1,1,1,0,20260101,20261231",
        "SVC-ALL,1,1,1,1,1,1,1,20260101,20261231"
      ].join("\n");

      // 2026-12-07 is a regular Monday (weekday); 2026-12-08 is Immaculate Conception (sunday_holiday)
      const calendarDatesCsv = [
        "service_id,date,exception_type",
        "SVC-NIGHT,20261207,1",
        "SVC-NIGHT,20261208,1"
      ].join("\n");

      const tripsCsv = [
        "route_id,service_id,trip_id,trip_headsign,direction_id",
        // B11 weekday/saturday trips (4 departures in 07:00 hour -> headways 6, 8, 6 -> median 6)
        "R-B11,SVC-WK-SAT,T-B11-1,Terminal Norte,0",
        "R-B11,SVC-WK-SAT,T-B11-2,Terminal Norte,0",
        "R-B11,SVC-WK-SAT,T-B11-3,Terminal Norte,0",
        "R-B11,SVC-WK-SAT,T-B11-4,Terminal Norte,0",
        "R-B11,SVC-WK-SAT,T-B11-REV,Portal Sur,1",
        // HK635 extended night trips past 24:00:00 (25:10:00 and 25:30:00)
        "R-HK635,SVC-NIGHT,T-HK-NIGHT-1,Fontibon Night,0",
        "R-HK635,SVC-NIGHT,T-HK-NIGHT-2,Fontibon Night,0",
        // TransMiCable frequency-based trip
        "R-CABLE,SVC-ALL,T-CABLE-1,Mirador del Paraiso,0",
        // Unrequested noise trips (only T-NOISE-1 is selected as representative pattern; T-NOISE-2..4 discarded)
        "R-NOISE,SVC-ALL,T-NOISE-1,Noise Dir 0,0",
        "R-NOISE,SVC-ALL,T-NOISE-2,Noise Dir 0,0",
        "R-NOISE,SVC-ALL,T-NOISE-3,Noise Dir 0,0",
        "R-NOISE,SVC-ALL,T-NOISE-4,Noise Dir 0,0"
      ].join("\n");

      const frequenciesCsv = [
        "trip_id,start_time,end_time,headway_secs,exact_times",
        "T-CABLE-1,06:00:00,07:00:00,300,0"
      ].join("\n");

      // Deliberately scramble stop_sequence order on T-B11-1 to verify sorting in tracked_route_patterns
      const stopTimesCsv = [
        "trip_id,arrival_time,departure_time,stop_id,stop_sequence",
        "T-B11-1,07:20:00,07:20:00,S3,3",
        "T-B11-1,07:00:00,07:00:00,S1,1",
        "T-B11-1,07:08:00,07:08:00,S2,2",
        "T-B11-2,07:06:00,07:06:00,S1,1",
        "T-B11-2,07:28:00,07:28:00,S3,3",
        "T-B11-3,07:14:00,07:14:00,S1,1",
        "T-B11-3,07:34:00,07:34:00,S3,3",
        "T-B11-4,07:20:00,07:20:00,S1,1",
        "T-B11-4,07:44:00,07:44:00,S3,3",
        "T-B11-REV,08:00:00,08:00:00,S3,1",
        "T-B11-REV,08:10:00,08:10:00,S2,2",
        "T-B11-REV,08:22:00,08:22:00,S1,3",
        // Extended GTFS times > 24:00:00 (25:10:00 = 90600s, 25:30:00 = 91800s -> hour_bucket = 1)
        "T-HK-NIGHT-1,25:10:00,25:10:00,S1,1",
        "T-HK-NIGHT-1,25:35:00,25:35:00,S3,2",
        "T-HK-NIGHT-2,25:30:00,25:30:00,S1,1",
        "T-HK-NIGHT-2,25:55:00,25:55:00,S3,2",
        // Frequency-based TransMiCable trip (template starts 05:00:00 at S4, arrives 05:13:00 at S5 -> 13 min runtime)
        "T-CABLE-1,05:00:00,05:00:00,S4,1",
        "T-CABLE-1,05:13:00,05:13:00,S5,2",
        // Noise rows: T-NOISE-1 kept only for pattern; T-NOISE-2..4 completely skipped!
        "T-NOISE-1,09:00:00,09:00:00,S1,1",
        "T-NOISE-1,09:10:00,09:10:00,S2,2",
        "T-NOISE-2,10:00:00,10:00:00,S1,1",
        "T-NOISE-2,10:10:00,10:10:00,S2,2",
        "T-NOISE-3,11:00:00,11:00:00,S1,1",
        "T-NOISE-3,11:10:00,11:10:00,S2,2",
        "T-NOISE-4,12:00:00,12:00:00,S1,1",
        "T-NOISE-4,12:10:00,12:10:00,S2,2"
      ].join("\n");

      await writeTestZipFile(zipPath, [
        { name: "GTFS/routes.txt", content: routesCsv },
        { name: "GTFS/stops.txt", content: stopsCsv },
        { name: "GTFS/calendar.txt", content: calendarCsv },
        { name: "GTFS/calendar_dates.txt", content: calendarDatesCsv },
        { name: "GTFS/trips.txt", content: tripsCsv },
        { name: "GTFS/frequencies.txt", content: frequenciesCsv },
        { name: "GTFS/stop_times.txt", content: stopTimesCsv }
      ]);

      const catalog = await parseGtfsZip({
        zipPath,
        targets: [
          { routeId: "R-B11", originStopId: "S1", destStopId: "S3" },
          { routeId: "R-HK635", originStopId: "S1", destStopId: "S3" },
          { routeId: "R-CABLE", originStopId: "S4", destStopId: "S5" }
        ]
      });

      // 1. Cross-system collision: both C25 routes preserved under separate route_ids
      const routesById = new Map(catalog.routes.map((r) => [r.routeId, r]));
      assert.equal(routesById.get("R-C25-T")?.shortName, "C25");
      assert.equal(routesById.get("R-C25-T")?.system, "troncal");
      assert.equal(routesById.get("R-C25-Z")?.shortName, "C25");
      assert.equal(routesById.get("R-C25-Z")?.system, "zonal_urbano");
      assert.deepEqual(routesById.get("R-HK635")?.riderCodes, ["HK635", "H635", "K635"]);
      assert.equal(routesById.get("R-CABLE")?.system, "transmicable");

      // Quoted stop name parsed cleanly
      const stopsById = new Map(catalog.stops.map((s) => [s.stopId, s]));
      assert.equal(stopsById.get("S3")?.name, "Calle 72, Av. Caracas");
      assert.equal(stopsById.get("S3")?.parentStation, "P-72");

      // 2. Representative stop patterns sorted by stop_sequence
      const b11Dir0 = catalog.routePatterns.find(
        (p) => p.routeId === "R-B11" && p.directionId === 0
      );
      const b11Dir1 = catalog.routePatterns.find(
        (p) => p.routeId === "R-B11" && p.directionId === 1
      );
      assert.deepEqual(b11Dir0?.stopIds, ["S1", "S2", "S3"]);
      assert.equal(b11Dir0?.headsign, "Terminal Norte");
      assert.deepEqual(b11Dir1?.stopIds, ["S3", "S2", "S1"]);

      // 3. Discarded non-target, non-representative stop_times rows
      assert.equal(catalog.stats.stopTimesScanned, 26);
      assert.equal(catalog.stats.stopTimesRetained, 20);

      // 4. B11 weekday profile (headways 6, 8, 6 -> median 6; runtimes 20, 22, 20, 24 -> median 21)
      const b11WeekdayH7 = catalog.legProfiles.find(
        (p) =>
          p.routeId === "R-B11" &&
          p.dayGroup === "weekday" &&
          p.hourBucket === 7
      );
      assert.ok(b11WeekdayH7);
      assert.equal(b11WeekdayH7.operates, true);
      assert.equal(b11WeekdayH7.schedHeadwayMin, 6);
      assert.equal(b11WeekdayH7.schedRuntimeMin, 21);
      assert.equal(b11WeekdayH7.firstDepSec, 25200); // 07:00:00
      assert.equal(b11WeekdayH7.lastDepSec, 26400); // 07:20:00

      // 5. B11 sunday_holiday explicit inactive marker rows (all 24 buckets operates=false)
      const b11HolidayProfiles = catalog.legProfiles.filter(
        (p) => p.routeId === "R-B11" && p.dayGroup === "sunday_holiday"
      );
      assert.equal(b11HolidayProfiles.length, 24);
      assert.equal(
        b11HolidayProfiles.every((p) => p.operates === false),
        true
      );

      // Verify direct interoperability with packages/core computeBackwardSchedule()
      const profileMap = new Map<string, LegProfileSnapshot>();
      for (const p of catalog.legProfiles) {
        profileMap.set(
          buildProfileKey({
            routeId: p.routeId,
            originStopId: p.originStopId,
            destStopId: p.destStopId,
            dayGroup: p.dayGroup,
            hourBucket: p.hourBucket
          }),
          {
            routeId: p.routeId,
            originStopId: p.originStopId,
            destStopId: p.destStopId,
            dayGroup: p.dayGroup,
            hourBucket: p.hourBucket,
            operates: p.operates,
            schedHeadwayMin: p.schedHeadwayMin,
            schedRuntimeMin: p.schedRuntimeMin,
            firstDepSec: p.firstDepSec,
            lastDepSec: p.lastDepSec
          }
        );
      }

      // 2026-12-08 is a statutory Colombia holiday (Immaculate Conception) -> B11 must be inactive_service
      const holidaySchedule = computeBackwardSchedule(
        {
          serviceDate: "2026-12-08",
          targetArrivalSec: 27600, // 07:40
          legs: [
            {
              seq: 1,
              legType: "transit",
              routeId: "R-B11",
              routeShortName: "B11",
              system: "troncal",
              originStopId: "S1",
              destStopId: "S3",
              defaultMinutes: 25
            }
          ]
        },
        profileMap
      );
      assert.equal(holidaySchedule.mode, "inactive_service");
      assert.equal(holidaySchedule.inactiveReasons[0]?.code, "route_not_operating");

      // 2026-12-07 is a regular Monday -> B11 operates cleanly
      const weekdaySchedule = computeBackwardSchedule(
        {
          serviceDate: "2026-12-07",
          targetArrivalSec: 27600, // 07:40
          legs: [
            {
              seq: 1,
              legType: "transit",
              routeId: "R-B11",
              routeShortName: "B11",
              system: "troncal",
              originStopId: "S1",
              destStopId: "S3",
              defaultMinutes: 25
            }
          ]
        },
        profileMap
      );
      assert.equal(weekdaySchedule.mode, "theoretical_schedule");

      // 6. Extended GTFS times (25:10:00 = 90600, 25:30:00 = 91800 -> hour_bucket = 1, headway = 20, runtime = 25)
      const nightProfile = catalog.legProfiles.find(
        (p) =>
          p.routeId === "R-HK635" &&
          p.dayGroup === "weekday" &&
          p.hourBucket === 1
      );
      assert.ok(nightProfile);
      assert.equal(nightProfile.operates, true);
      assert.equal(nightProfile.firstDepSec, 90600);
      assert.equal(nightProfile.lastDepSec, 91800);
      assert.equal(nightProfile.schedHeadwayMin, 20);
      assert.equal(nightProfile.schedRuntimeMin, 25);

      // Also mapped to sunday_holiday via calendar_dates.txt (2026-12-08 holiday!)
      const nightHolidayProfile = catalog.legProfiles.find(
        (p) =>
          p.routeId === "R-HK635" &&
          p.dayGroup === "sunday_holiday" &&
          p.hourBucket === 1
      );
      assert.ok(nightHolidayProfile);
      assert.equal(nightHolidayProfile.operates, true);

      // 7. frequencies.txt handling (TransMiCable: 06:00-07:00, headway_secs = 300 -> 5 min, runtime 13 min)
      const cableH6 = catalog.legProfiles.find(
        (p) =>
          p.routeId === "R-CABLE" &&
          p.dayGroup === "weekday" &&
          p.hourBucket === 6
      );
      assert.ok(cableH6);
      assert.equal(cableH6.operates, true);
      assert.equal(cableH6.schedHeadwayMin, 5);
      assert.equal(cableH6.schedRuntimeMin, 13);
      assert.equal(cableH6.firstDepSec, 21600); // 06:00:00
      assert.equal(cableH6.lastDepSec, 24900); // 06:55:00
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("BUG-002: selects full canonical stop pattern over early short-turn trips and aggregates both patterns into leg profiles", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "transmitracker-bug002-"));
    try {
      const zipPath = path.join(tmpDir, "multi-pattern-gtfs.zip");

      const routesCsv = [
        "route_id,route_short_name,route_long_name,route_desc,route_type,route_color",
        '11853,4,"Portal Sur",Troncal,3,E30613'
      ].join("\n");

      const stopsCsv = [
        "stop_id,stop_code,stop_name,stop_lat,stop_lon,parent_station",
        "S1,61215,Heroes,4.6682,-74.0603,",
        "S2,61220,Calle 72,4.6584,-74.0628,",
        "S3,61558,Campin-UAN,4.6458,-74.0785,",
        "S4,61578,Paloquemao,4.6169,-74.0897,",
        "S5,73814,Ricaurte,4.6130,-74.0928,",
        "S6,61765,Santa Isabel,4.6024,-74.1038,",
        "S7,61740,Madelena,4.5961,-74.1548,",
        "S8,62011,Portal Sur,4.5962,-74.1695,"
      ].join("\n");

      const calendarCsv = [
        "service_id,monday,tuesday,wednesday,thursday,friday,saturday,sunday,start_date,end_date",
        "SVC-WK,1,1,1,1,1,0,0,20260101,20261231"
      ].join("\n");

      // Trip A (short-turn from Ricaurte -> Portal Sur) deliberately appears FIRST in trips.txt
      // and stop_times.txt with empty direction_id (normalized to 0), mirroring Bogota Ruta 4.
      const tripsCsv = [
        "route_id,service_id,trip_id,trip_headsign,direction_id,shape_id",
        "11853,SVC-WK,T-A-SHORT,Portal Sur,,11853",
        "11853,SVC-WK,T-B-FULL,Portal Sur,,11853",
        "11853,SVC-WK,T-C-FULL,Portal Sur,,11853"
      ].join("\n");

      const stopTimesCsv = [
        "trip_id,arrival_time,departure_time,stop_id,stop_sequence",
        // Trip A: early morning 4-stop short-turn (Ricaurte 06:00 -> Portal Sur 06:15, 15 min)
        "T-A-SHORT,06:00:00,06:00:00,S5,1",
        "T-A-SHORT,06:05:00,06:05:00,S6,2",
        "T-A-SHORT,06:10:00,06:10:00,S7,3",
        "T-A-SHORT,06:15:00,06:15:00,S8,4",
        // Trip B: full 8-stop corridor (Heroes 06:00 -> Ricaurte 06:10 -> Portal Sur 06:25)
        // Deliberately scramble two stop_sequence entries to confirm canonical ordering.
        "T-B-FULL,06:03:00,06:03:00,S2,2",
        "T-B-FULL,06:00:00,06:00:00,S1,1",
        "T-B-FULL,06:06:00,06:06:00,S3,3",
        "T-B-FULL,06:08:00,06:08:00,S4,4",
        "T-B-FULL,06:10:00,06:10:00,S5,5",
        "T-B-FULL,06:15:00,06:15:00,S6,6",
        "T-B-FULL,06:20:00,06:20:00,S7,7",
        "T-B-FULL,06:25:00,06:25:00,S8,8",
        // Trip C: full 8-stop corridor (Heroes 06:12 -> Ricaurte 06:22 -> Portal Sur 06:37)
        "T-C-FULL,06:12:00,06:12:00,S1,1",
        "T-C-FULL,06:15:00,06:15:00,S2,2",
        "T-C-FULL,06:18:00,06:18:00,S3,3",
        "T-C-FULL,06:20:00,06:20:00,S4,4",
        "T-C-FULL,06:22:00,06:22:00,S5,5",
        "T-C-FULL,06:27:00,06:27:00,S6,6",
        "T-C-FULL,06:32:00,06:32:00,S7,7",
        "T-C-FULL,06:37:00,06:37:00,S8,8"
      ].join("\n");

      await writeTestZipFile(zipPath, [
        { name: "routes.txt", content: routesCsv },
        { name: "stops.txt", content: stopsCsv },
        { name: "calendar.txt", content: calendarCsv },
        { name: "trips.txt", content: tripsCsv },
        { name: "stop_times.txt", content: stopTimesCsv }
      ]);

      const targets = [
        { routeId: "11853", originStopId: "S1", destStopId: "S8" },
        { routeId: "11853", originStopId: "S5", destStopId: "S8" }
      ];

      const catalog = await parseGtfsZip({ zipPath, targets });

      // 1. Canonical pattern must be the full 8-stop sequence (#01 Heroes .. #08 Portal Sur)
      assert.equal(catalog.routePatterns.length, 1);
      assert.deepEqual(catalog.routePatterns[0], {
        routeId: "11853",
        directionId: 0,
        headsign: "Portal Sur",
        stopIds: ["S1", "S2", "S3", "S4", "S5", "S6", "S7", "S8"]
      });

      // 2. Full-corridor pair (Heroes S1 -> Portal Sur S8): Trips B (06:00) & C (06:12)
      const fullCorridorH6 = catalog.legProfiles.find(
        (p) =>
          p.routeId === "11853" &&
          p.originStopId === "S1" &&
          p.destStopId === "S8" &&
          p.dayGroup === "weekday" &&
          p.hourBucket === 6
      );
      assert.ok(fullCorridorH6);
      assert.equal(fullCorridorH6.operates, true);
      assert.equal(fullCorridorH6.schedHeadwayMin, 12);
      assert.equal(fullCorridorH6.schedRuntimeMin, 25);
      assert.equal(fullCorridorH6.firstDepSec, 21600); // 06:00:00
      assert.equal(fullCorridorH6.lastDepSec, 22320); // 06:12:00

      // 3. Shared sub-corridor pair (Ricaurte S5 -> Portal Sur S8):
      //    ALL 3 trips contribute (Trip A short-turn 06:00, Trip B full 06:10, Trip C full 06:22)
      //    Headway deltas: 10 min, 12 min -> median = 11 min; runtime = 15 min.
      const subCorridorH6 = catalog.legProfiles.find(
        (p) =>
          p.routeId === "11853" &&
          p.originStopId === "S5" &&
          p.destStopId === "S8" &&
          p.dayGroup === "weekday" &&
          p.hourBucket === 6
      );
      assert.ok(subCorridorH6);
      assert.equal(subCorridorH6.operates, true);
      assert.equal(subCorridorH6.schedHeadwayMin, 11);
      assert.equal(subCorridorH6.schedRuntimeMin, 15);
      assert.equal(subCorridorH6.firstDepSec, 21600); // 06:00:00 (Trip A)
      assert.equal(subCorridorH6.lastDepSec, 22920); // 06:22:00 (Trip C)

      // 4. US-012 on-demand leg profile extraction matches parseGtfsZip across both full & short-turn trips
      const extracted = await extractLegProfilesFromGtfsZip({ zipPath, targets });
      assert.equal(extracted.matchedTargetsCount, 2);
      assert.deepEqual(extracted.legProfiles, catalog.legProfiles);
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("BUG-002: breaks pattern ties deterministically by frequency then trip_id/shape_id, handles interleaved stop_times, and ignores unknown/repeated stops", async () => {
    // Unit-check deterministic comparator ordering
    assert.ok(
      comparePatternCandidates(
        { distinctStopCount: 8, tripCount: 1, bestTripId: "T-Z", bestShapeId: "SH-Z" },
        { distinctStopCount: 4, tripCount: 100, bestTripId: "T-A", bestShapeId: "SH-A" }
      ) < 0
    );
    assert.ok(
      comparePatternCandidates(
        { distinctStopCount: 8, tripCount: 5, bestTripId: "T-Z", bestShapeId: "SH-Z" },
        { distinctStopCount: 8, tripCount: 2, bestTripId: "T-A", bestShapeId: "SH-A" }
      ) < 0
    );
    assert.ok(
      comparePatternCandidates(
        { distinctStopCount: 8, tripCount: 2, bestTripId: "T-A", bestShapeId: "SH-Z" },
        { distinctStopCount: 8, tripCount: 2, bestTripId: "T-B", bestShapeId: "SH-A" }
      ) < 0
    );
    assert.ok(
      comparePatternCandidates(
        { distinctStopCount: 8, tripCount: 2, bestTripId: "T-A", bestShapeId: "SH-1" },
        { distinctStopCount: 8, tripCount: 2, bestTripId: "T-A", bestShapeId: "SH-2" }
      ) < 0
    );

    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "transmitracker-bug002-ties-"));
    try {
      const zipPath = path.join(tmpDir, "ties-and-interleaved.zip");

      const routesCsv = [
        "route_id,route_short_name,route_long_name,route_desc,route_type,route_color",
        'R-FREQ,F1,"Frequency Tiebreak",Troncal,3,E30613',
        'R-LEX,L1,"Lex Tiebreak",Troncal,3,E30613',
        'R-INTER,I1,"Interleaved StopTimes",Troncal,3,E30613'
      ].join("\n");

      const stopsCsv = [
        "stop_id,stop_code,stop_name,stop_lat,stop_lon,parent_station",
        "S1,1,Stop 1,4.60,-74.10,",
        "S2,2,Stop 2,4.61,-74.10,",
        "S3,3,Stop 3,4.62,-74.10,",
        "S4,4,Stop 4,4.63,-74.10,",
        "S5,5,Stop 5,4.64,-74.10,"
      ].join("\n");

      const calendarCsv = [
        "service_id,monday,tuesday,wednesday,thursday,friday,saturday,sunday,start_date,end_date",
        "SVC-WK,1,1,1,1,1,0,0,20260101,20261231"
      ].join("\n");

      const tripsCsv = [
        "route_id,service_id,trip_id,trip_headsign,direction_id,shape_id",
        // R-FREQ:
        //   T-F-LOOP has 5 rows but only 2 distinct valid stops (plus 1 unknown stop S999) -> must lose
        //   T-F-RARE has 3 distinct stops (S1,S2,S4) with 1 trip (appears first, smaller trip_id)
        //   T-F-DOM-1 & T-F-DOM-2 have 3 distinct stops (S1,S2,S3) with 2 trips -> must win by frequency
        "R-FREQ,SVC-WK,T-F-LOOP,Loop Bad,0,SH-0",
        "R-FREQ,SVC-WK,T-F-RARE,Rare Detour,0,SH-1",
        "R-FREQ,SVC-WK,T-F-DOM-1,Dominant Main,0,SH-2",
        "R-FREQ,SVC-WK,T-F-DOM-2,Dominant Main,0,SH-2",
        // R-LEX:
        //   Two 3-stop patterns with 1 trip each; T-L-2 appears first in file, T-L-1 appears second
        //   -> T-L-1 must win deterministically via lexicographical trip_id tie-break
        "R-LEX,SVC-WK,T-L-2,Pattern Two,0,SH-B",
        "R-LEX,SVC-WK,T-L-1,Pattern One,0,SH-A",
        // R-INTER:
        //   Non-contiguous interleaved stop_times rows across short-turn and full trips
        "R-INTER,SVC-WK,T-I-SHORT,Short,0,SH-I",
        "R-INTER,SVC-WK,T-I-FULL,Full Corridor,0,SH-I"
      ].join("\n");

      const stopTimesCsv = [
        "trip_id,arrival_time,departure_time,stop_id,stop_sequence",
        // R-FREQ trips
        "T-F-LOOP,05:00:00,05:00:00,S1,1",
        "T-F-LOOP,05:02:00,05:02:00,S2,2",
        "T-F-LOOP,05:04:00,05:04:00,S1,3",
        "T-F-LOOP,05:06:00,05:06:00,S2,4",
        "T-F-LOOP,05:08:00,05:08:00,S999,5",
        "T-F-RARE,06:00:00,06:00:00,S1,1",
        "T-F-RARE,06:05:00,06:05:00,S2,2",
        "T-F-RARE,06:10:00,06:10:00,S4,3",
        "T-F-DOM-1,06:15:00,06:15:00,S1,1",
        "T-F-DOM-1,06:20:00,06:20:00,S2,2",
        "T-F-DOM-1,06:25:00,06:25:00,S3,3",
        "T-F-DOM-2,06:30:00,06:30:00,S1,1",
        "T-F-DOM-2,06:35:00,06:35:00,S2,2",
        "T-F-DOM-2,06:40:00,06:40:00,S3,3",
        // R-LEX trips (T-L-2 listed first, T-L-1 listed second)
        "T-L-2,07:00:00,07:00:00,S1,1",
        "T-L-2,07:05:00,07:05:00,S2,2",
        "T-L-2,07:10:00,07:10:00,S5,3",
        "T-L-1,07:15:00,07:15:00,S1,1",
        "T-L-1,07:20:00,07:20:00,S2,2",
        "T-L-1,07:25:00,07:25:00,S4,3",
        // R-INTER trips: deliberately interleaved non-contiguous rows and out-of-order sequences
        "T-I-SHORT,08:00:00,08:00:00,S4,1",
        "T-I-FULL,08:15:00,08:15:00,S4,4",
        "T-I-SHORT,08:05:00,08:05:00,S5,2",
        "T-I-FULL,08:00:00,08:00:00,S1,1",
        "T-I-FULL,08:10:00,08:10:00,S3,3",
        "T-I-FULL,08:20:00,08:20:00,S5,5",
        "T-I-FULL,08:05:00,08:05:00,S2,2"
      ].join("\n");

      await writeTestZipFile(zipPath, [
        { name: "routes.txt", content: routesCsv },
        { name: "stops.txt", content: stopsCsv },
        { name: "calendar.txt", content: calendarCsv },
        { name: "trips.txt", content: tripsCsv },
        { name: "stop_times.txt", content: stopTimesCsv }
      ]);

      const catalog = await parseGtfsZip({ zipPath });
      const byRoute = new Map(catalog.routePatterns.map((p) => [p.routeId, p]));

      assert.deepEqual(byRoute.get("R-FREQ"), {
        routeId: "R-FREQ",
        directionId: 0,
        headsign: "Dominant Main",
        stopIds: ["S1", "S2", "S3"]
      });

      assert.deepEqual(byRoute.get("R-LEX"), {
        routeId: "R-LEX",
        directionId: 0,
        headsign: "Pattern One",
        stopIds: ["S1", "S2", "S4"]
      });

      assert.deepEqual(byRoute.get("R-INTER"), {
        routeId: "R-INTER",
        directionId: 0,
        headsign: "Full Corridor",
        stopIds: ["S1", "S2", "S3", "S4", "S5"]
      });
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });
});
