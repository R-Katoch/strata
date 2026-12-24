import { test } from "node:test";
import assert from "node:assert/strict";
import { extractOrm } from "../src/orm.js";

/**
 * Columns reached through an ORM.
 *
 * The SQL extractor sees columns inside query strings. A service using Sequelize has no query
 * strings, so every column it touched was missing — and "nothing reads this column" was being
 * said about columns that several services read.
 */

test("a model declares its table, and only when it says so", () => {
  const decl = extractOrm("m.ts", `
@Table({ tableName: 'zone_update_requests', underscored: true })
export class ZoneUpdateRequestModel extends Model {}
`);
  assert.deepEqual(decl.models, [{ name: "ZoneUpdateRequestModel", table: "zone_update_requests", line: 2 }]);

  // Sequelize would infer a table from the class name. Inferring one here would attribute
  // real columns to a table that may not exist.
  const guessy = extractOrm("m.ts", `
@Table({ underscored: true })
export class OrphanModel extends Model {}
`);
  assert.equal(guessy.models.length, 0);
  assert.match(guessy.unresolved[0]!.why, /does not declare a tableName/);
});

test("a where clause names the columns it filters on", () => {
  const { sites } = extractOrm("s.ts", `
class S {
  constructor(@InjectModel(ZoneUpdateRequestModel) private readonly zoneUpdateRequest: typeof ZoneUpdateRequestModel) {}
  async clear(id: string) {
    await this.zoneUpdateRequest.destroy({ where: { entity_id: id, entity_type: 'ADDRESS', status: 10 } });
  }
}
`);
  assert.equal(sites.length, 1);
  const site = sites[0]!;
  assert.equal(site.model, "ZoneUpdateRequestModel");
  assert.equal(site.certain, true);
  assert.deepEqual(site.columns.map((c) => c.column).sort(), ["entity_id", "entity_type", "status"]);
  assert.ok(site.columns.every((c) => c.kind === "FILTERS"));
  // A delete names no column but still changes the table.
  assert.equal(site.tableLevel, "WRITES");
});

test("a write names written columns and filtered columns differently", () => {
  const { sites } = extractOrm("s.ts", `
class S {
  constructor(@InjectModel(RiderModel) private readonly riderModel: typeof RiderModel) {}
  async go() {
    await this.riderModel.update({ status: 2, updated_at: new Date() }, { where: { id: 7 } });
  }
}
`);
  const site = sites[0]!;
  const kind = (c: string) => site.columns.find((x) => x.column === c)?.kind;
  assert.equal(kind("status"), "WRITES");
  assert.equal(kind("updated_at"), "WRITES");
  assert.equal(kind("id"), "FILTERS");
});

test("attributes are projections, and order is a read", () => {
  const { sites } = extractOrm("s.ts", `
class S {
  constructor(@InjectModel(TripModel) private readonly tripModel: typeof TripModel) {}
  async go() {
    await this.tripModel.findAll({ attributes: ['id', 'fare'], order: [['created_at', 'DESC']], where: { rider_id: 1 } });
  }
}
`);
  const site = sites[0]!;
  const kind = (c: string) => site.columns.find((x) => x.column === c)?.kind;
  assert.equal(kind("id"), "PROJECTS");
  assert.equal(kind("fare"), "PROJECTS");
  assert.equal(kind("created_at"), "FILTERS");
  assert.equal(kind("rider_id"), "FILTERS");
  // "DESC" is a direction, not a column.
  assert.equal(site.columns.find((c) => c.column === "DESC"), undefined);
});

test("operators are followed, not mistaken for columns", () => {
  const { sites } = extractOrm("s.ts", `
class S {
  constructor(@InjectModel(M) private readonly m: typeof M) {}
  async go() {
    await this.m.findAll({ where: { [Op.and]: [{ sku: 'x' }, { qty: { [Op.gt]: 0 } }] } });
  }
}
`);
  const cols = sites[0]!.columns.map((c) => c.column).sort();
  assert.deepEqual(cols, ["qty", "sku"]);
});

test("an ordinary array method is not an ORM call", () => {
  // find, update, count and save are everyday JavaScript names. Treating each as a query
  // produced 1,639 bogus "could not identify the model" gaps on this estate.
  const { sites, unresolved } = extractOrm("s.js", `
const rows = [1, 2, 3];
const hit = rows.find(function (r) { return r > 1; });
counter.update({ a: 1 });
`);
  assert.equal(unresolved.length, 0, "an array method was reported as an unmapped model");
  assert.ok(sites.every((s) => !s.certain), "an array method was treated as a certain model call");
});

test("an uncertain receiver produces nothing, even when its name matches a real model", () => {
  // The `certain` check used to be consulted only when the TABLE LOOKUP failed. So an
  // ordinary local variable sharing a name with a real model elsewhere in the repository —
  // a cache, a DTO, an array called AlertModel — resolved to that model's table and was
  // recorded as a confirmed read of it. A fabricated fact, indistinguishable from a real one.
  const { sites } = extractOrm("s.js", `
const AlertModel = loadFromCache();
const hit = AlertModel.find({ severity: 2 });
`);
  // It may be collected as a candidate, but never as a confident one.
  assert.ok(sites.every((s) => !s.certain),
    "a plain variable was treated as a confidently resolved model");
});
