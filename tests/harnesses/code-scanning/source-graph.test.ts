import { test, expect } from "bun:test";
import { buildSourceGraph } from "../../../src/harnesses/code-scanning/source-graph";
import type { Project } from "../../../src/harnesses/code-scanning/project";

test("source graph follows snapshot-local imports and exposes reverse callers and route leads", () => {
  const files = new Map([
    ["src/api/route.ts", `import { guard } from '@/auth';\nimport { db } from '../db';\nimport secret from '../../../outside';\nexport async function GET() { return guard(db); }`],
    ["src/auth/index.ts", "export const guard = x => x;"],
    ["src/db.ts", "export const db = {};"],
  ]);
  const graph = buildSourceGraph({files} as Project);
  expect(graph.summary).toEqual({files:3, importEdges:2, rubyEdges:0, routeHandlers:1});
  expect(graph.neighbors("src/api/route.ts").edges).toEqual([
    {kind:"imports",file:"src/auth/index.ts"}, {kind:"imports",file:"src/db.ts"},
  ]);
  expect(graph.neighbors("src/db.ts").edges).toEqual([{kind:"imported_by",file:"src/api/route.ts"}]);
  expect(graph.neighbors("src/api/route.ts").routes).toEqual([{method:"GET",line:4}]);
  expect(graph.neighbors("../outside").error).toBeDefined();
});

test("Ruby graph links local requires, Rails constants, inheritance and concerns", () => {
  const files = new Map([
    ["config/boot.rb", `require_relative "../lib/auth"\nrequire("billing/client")\nrequire "json"`],
    ["lib/auth.rb", "module Auth; end"],
    ["lib/billing/client.rb", "module Billing::Client; end"],
    ["app/controllers/admin/payments_controller.rb", `module Admin\n  class PaymentsController < ApplicationController\n    include TenantGuard\n    prepend AuditTrail\n    extend ControllerHelpers\n    def create\n      Billing::Charge.call\n      User.find(1)\n      Token.find(1)\n    end\n  end\nend`],
    ["app/controllers/application_controller.rb", "class ApplicationController; end"],
    ["app/controllers/concerns/tenant_guard.rb", "module TenantGuard; end"],
    ["app/controllers/concerns/audit_trail.rb", "module AuditTrail; end"],
    ["app/controllers/concerns/controller_helpers.rb", "module ControllerHelpers; end"],
    ["app/services/billing/charge.rb", "module Billing\n  class Charge; end\nend"],
    ["app/models/user.rb", "class User; end"],
    ["app/models/token.rb", "class Token; end"],
    ["app/services/token.rb", "class Token; end"],
  ]);
  const graph = buildSourceGraph({files} as Project);
  expect(graph.summary).toEqual({files:12, importEdges:0, rubyEdges:8, routeHandlers:0});
  expect(graph.neighbors("config/boot.rb").edges).toEqual([
    {kind:"requires",file:"lib/auth.rb",line:1},
    {kind:"requires",file:"lib/billing/client.rb",line:1},
  ]);
  expect(graph.neighbors("app/controllers/admin/payments_controller.rb").edges).toEqual([
    {kind:"inherits",file:"app/controllers/application_controller.rb",line:1},
    {kind:"includes",file:"app/controllers/concerns/tenant_guard.rb",line:1},
    {kind:"prepends",file:"app/controllers/concerns/audit_trail.rb",line:1},
    {kind:"extends",file:"app/controllers/concerns/controller_helpers.rb",line:1},
    {kind:"references",file:"app/services/billing/charge.rb",line:2},
    {kind:"references",file:"app/models/user.rb",line:1},
  ]);
  expect(graph.neighbors("app/services/billing/charge.rb").edges).toEqual([
    {kind:"referenced_by",file:"app/controllers/admin/payments_controller.rb",line:7},
  ]);
});

test("Ruby graph ignores comments, literals, ambiguous constants and paths outside the snapshot", () => {
  const files = new Map([
    ["app/controllers/payments_controller.rb", `class PaymentsController\n  # Guard.call\n  message = "Guard.call"\n  quoted = %q{Guard.call}\n  pattern = /Guard.call/\n  sql = <<~SQL\n    Guard.call\n  SQL\n  require_relative "../../../outside"\n  Token.find(1)\n  Ghost.find(1)\n  ::Audit.call\nend`],
    ["app/services/guard.rb", "class Guard; end"],
    ["app/models/token.rb", "class Token; end"],
    ["app/services/token.rb", "class Token; end"],
    ["app/models/concerns/audit.rb", "module Audit; end"],
    ["app/services/sql.rb", "class SQL; end"],
    ["spec/fixtures/app/models/ghost.rb", "class Ghost; end"],
  ]);
  const graph = buildSourceGraph({files} as Project);
  expect(graph.summary.rubyEdges).toBe(1);
  expect(graph.neighbors("app/controllers/payments_controller.rb").edges).toEqual([
    {kind:"references",file:"app/models/concerns/audit.rb",line:1},
  ]);
});
