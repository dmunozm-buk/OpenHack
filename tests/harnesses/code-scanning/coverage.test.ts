import { reviewed, withReviews } from "./review-fixture";
import { test, expect } from "bun:test";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { inventory, scanInventoryLimits } from "../../../src/harnesses/code-scanning/project";
import { planSource, coverageSummary } from "../../../src/harnesses/code-scanning/coverage";
import { canonicalizeEvidence, confirmationGap, newReport, scan } from "../../../src/harnesses/code-scanning/scanner";
import { MAX_FINDINGS_PER_REVIEW } from "../../../src/harnesses/code-scanning/types";
import { Store } from "../../../src/harnesses/code-scanning/store";
import { OpenAIClient, type AgentClient, type AgentOptions } from "../../../src/harnesses/code-scanning/openai";
const recon = { overview: "Fixture", stack: [], entryPoints: [], trustBoundaries: [], risks: [] };

test("inventory admits high-priority source before lower-priority files without changing snapshot order", async () => {
  const root = await mkdtemp(join(tmpdir(), "openhack-priority-"));
  try {
    await mkdir(join(root, "a-docs"));
    await mkdir(join(root, "z-app", "api"), { recursive: true });
    await writeFile(join(root, "a-docs", "guide.md"), "Documentation");
    await writeFile(join(root, "package.json"), '{"name":"priority-fixture"}');
    await writeFile(join(root, "z-app", "api", "route.ts"), "export const GET = () => true;");
    const full = await inventory(root);
    expect([...full.files.keys()]).toEqual(["a-docs/guide.md", "package.json", "z-app/api/route.ts"]);
    const limited = await inventory(root, undefined, { maxFiles: 2, maxBytes: 1000, maxFileBytes: 1000 });
    expect([...limited.files.keys()]).toEqual(["package.json", "z-app/api/route.ts"]);
    expect(limited.omissions).toEqual([{ path: "a-docs/guide.md", reason: "Snapshot file or byte limit" }]);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("scan inventory includes files above the default cap and plans their lines exactly", async () => {
  const root = await mkdtemp(join(tmpdir(), "openhack-large-source-"));
  try {
    const source = "const value = true;\n".repeat(18_000);
    await writeFile(join(root, "large.ts"), source);
    expect((await inventory(root)).files.has("large.ts")).toBe(false);
    const project = await inventory(root, undefined, scanInventoryLimits);
    expect(project.files.get("large.ts")).toBe(source);
    const segments = planSource(project).flat();
    expect(segments.length).toBeGreaterThan(1);
    expect(segments[0]!.from).toBe(0);
    expect(segments.at(-1)!.to).toBe(source.length);
    for (let index = 0; index < segments.length; index++) {
      const segment = segments[index]!;
      if (index) expect(segment.from).toBe(segments[index - 1]!.to);
      expect(segment.start).toBe(source.slice(0, segment.from).split("\n").length);
      expect(segment.end).toBe(source.slice(0, segment.to).split("\n").length);
    }
    const report = newReport(root, "test");
    const client: AgentClient = { async run<T>(options: AgentOptions<T>) {
      return options.schema.parse(withReviews(options.name === "Recon" ? recon : { findings: [] }, options.prompt));
    } };
    await scan({ report, store: new Store(root, join(root, ".openhack")), client, steps: 2, workers: 4, signal: AbortSignal.timeout(10_000), onChange() {} });
    expect(report.state).toBe("complete");
    expect(report.inventory.files).toBe(1);
  } finally { await rm(root, { recursive: true, force: true }); }
}, 12_000);

test("a saturated research result gets one focused pass for additional findings", async () => {
  const root = await mkdtemp(join(tmpdir(), "openhack-saturated-"));
  try {
    const lines = Array.from({ length: MAX_FINDINGS_PER_REVIEW + 1 }, (_, index) => `const value${index} = true;`);
    await writeFile(join(root, "app.ts"), lines.join("\n"));
    const candidate = (index: number) => ({ title: `Finding ${index}`, severity: "medium" as const, cwe: "CWE-200", file: "app.ts", line: index + 1, endLine: index + 1,
      summary: "Fixture", evidence: lines[index]!, dataFlow: "Fixture", impact: "Fixture", remediation: "Fixture" });
    const report = newReport(root, "test");
    const client: AgentClient = { async run<T>(options: AgentOptions<T>) {
      await options.beforeRequest?.(); options.onFinish?.("completed");
      if (options.name === "Recon") return options.schema.parse(recon);
      if (["Advocacy", "Validation", "Judgment"].includes(options.name)) return options.schema.parse({ verdict: "rejected", severity: "medium", reason: "Fixture" });
      expect(options.steps).toBe(2);
      const findings = options.name === "Access & identity" ? lines.slice(0, MAX_FINDINGS_PER_REVIEW).map((_, index) => candidate(index))
        : options.name.startsWith("Recover ") ? [candidate(MAX_FINDINGS_PER_REVIEW)] : [];
      return options.schema.parse({ findings, reviews: reviewed(options.prompt).map(item => ({ ...item, defect: findings.length ? "reported" : "none" })) });
    } };
    await scan({ report, store: new Store(root, join(root, ".openhack")), client, steps: 2, workers: 4, signal: AbortSignal.timeout(5000), onChange() {} });
    expect(report.state).toBe("complete");
    expect(report.findings).toHaveLength(MAX_FINDINGS_PER_REVIEW + 1);
    const recovery = report.execution!.tasks.filter(task => task.recoveryOf);
    expect(recovery).toHaveLength(1);
    expect(recovery[0]!.instruction).toContain("candidate output limit");
    expect(report.execution!.tasks.find(task => task.id === recovery[0]!.recoveryOf)?.recovered).toBe(true);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("confirmation requires actionable severity consensus", () => {
  const verdict = (severity: "critical" | "high" | "medium" | "low", value: "validated" | "rejected" | "uncertain" = "validated") => ({verdict:value, severity, reason:"Fixture"});
  expect(confirmationGap(verdict("high"), verdict("high"), verdict("high"))).toBeUndefined();
  expect(confirmationGap(verdict("high"), verdict("medium"), verdict("high"))).toContain("severity");
  expect(confirmationGap(verdict("low"), verdict("low"), verdict("low"))).toContain("low");
  expect(confirmationGap(verdict("high", "rejected"), verdict("high"), verdict("high"))).toContain("disagree");
});

test("evidence anchoring repairs only a unique exact source block", () => {
  const source = "first\n  const bounded = await response.text();\nif (bounded.length > limit) throw new Error();\nlast";
  const project = {root: "/fixture", files: new Map([["app.ts", source]]), bytes: source.length, skipped: 0, limited: false, omissions: [], readFiles: new Set<string>()};
  const candidate = {title: "Late size check", severity: "medium" as const, cwe: "CWE-400", file: "app.ts", line: 1, endLine: 2, summary: "fixture", evidence: "const bounded = await response.text();\nif (bounded.length > limit) throw new Error();", dataFlow: "fixture", impact: "fixture", remediation: "fixture"};
  expect(canonicalizeEvidence(candidate, project)).toMatchObject({line: 2, endLine: 3, evidence: "  const bounded = await response.text();\nif (bounded.length > limit) throw new Error();"});
  const ambiguous = {...candidate, evidence: "last", line: 1, endLine: 1};
  project.files.set("app.ts", `${source}\nlast`);
  expect(canonicalizeEvidence(ambiguous, project)).toEqual(ambiguous);
});

test("primary imports do not consume related-source excerpt slots", async () => {
  const root = await mkdtemp(join(tmpdir(), "openhack-related-source-"));
  try {
    // The first assignment contains entry, primary, and the four filler files.
    const imports = ["b-primary", "z-one", "z-two", "z-three", "z-four"];
    const files = [...imports, "filler-a", "filler-b", "filler-c", "filler-d"];
    for (const file of files) {
      await writeFile(join(root, file + ".ts"), "export default " + JSON.stringify(file) + ";");
    }
    await writeFile(join(root, "a-entry.ts"), imports.map((file, i) =>
      `import dep${i} from "./${file}";`).join("\n"));

    const prompts: string[] = [];
    const client: AgentClient = { async run<T>(options: AgentOptions<T>) {
      if (options.prompt.includes("SOURCE a-entry.ts · lines") && options.prompt.includes("Bounded related-source context")) {
        prompts.push(options.prompt);
      }
      return options.schema.parse(withReviews(options.name === "Recon" ? recon : {findings: []}, options.prompt));
    }};
    const report = newReport(root, "test");
    await scan({report, store: new Store(root, join(root, ".openhack")), client, steps: 2, signal: AbortSignal.timeout(5000), onChange() {}});
    expect(report.state).toBe("complete");
    expect(prompts.length).toBeGreaterThan(0);
    for (const prompt of prompts) {
      expect(prompt).toContain("SOURCE b-primary.ts · lines");
      const excerpts = [...prompt.matchAll(/^RELATED TO a-entry\.ts: imports (.+)\n1: (.+)$/gm)];
      expect(excerpts.map(match => [match[1], match[2]])).toEqual([
        ["z-four.ts", 'export default "z-four";'],
        ["z-one.ts", 'export default "z-one";'],
        ["z-three.ts", 'export default "z-three";'],
      ]);
    }
  } finally {
    await rm(root, {recursive: true, force: true});
  }
});

test("Ruby reviews receive related source around a late constant definition", async () => {
  const root = await mkdtemp(join(tmpdir(), "openhack-ruby-context-"));
  try {
    await mkdir(join(root, "app", "controllers"), {recursive: true});
    await mkdir(join(root, "app", "services"), {recursive: true});
    await writeFile(join(root, "app", "controllers", "a_entry_controller.rb"),
      "class AEntryController\n  ZCharge.call\nend");
    for (let i = 0; i < 5; i++) await writeFile(join(root, "app", "controllers", `filler_${i}_controller.rb`),
      `class Filler${i}Controller; end`);
    const padding = Array.from({length: 79}, (_, i) => `# padding ${i}`).join("\n");
    await writeFile(join(root, "app", "services", "z_charge.rb"), `${padding}\nclass ZCharge\n  def self.call; end\nend`);

    const prompts: string[] = [];
    const client: AgentClient = { async run<T>(options: AgentOptions<T>) {
      if (options.name !== "Recon" && options.prompt.includes("SOURCE app/controllers/a_entry_controller.rb · lines")) prompts.push(options.prompt);
      return options.schema.parse(withReviews(options.name === "Recon" ? recon : {findings: []}, options.prompt));
    }};
    const report = newReport(root, "test");
    await scan({report, store: new Store(root, join(root, ".openhack")), client, steps: 2, signal: AbortSignal.timeout(5000), onChange() {}});
    expect(report.state).toBe("complete");
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toContain("RELATED TO app/controllers/a_entry_controller.rb: references app/services/z_charge.rb (near line 80)");
    expect(prompts[0]).toContain("80: class ZCharge");
    expect(prompts[0]).not.toContain("SOURCE app/services/z_charge.rb · lines");
  } finally { await rm(root, {recursive: true, force: true}); }
});

test("large repository includes manifests and assigns every source byte, including late files", async () => {
  const root = await mkdtemp(join(tmpdir(), "openhack-coverage-"));
  try {
    const body = "// filler\n".repeat(850);
    await Promise.all(Array.from({length: 1147}, (_, i) => writeFile(join(root, `file-${String(i).padStart(4,"0")}.ts`), body)));
    await writeFile(join(root, "package.json"), '{"name":"large-fixture"}');
    const project = await inventory(root);
    expect(project.bytes).toBeGreaterThan(8_000_000); expect(project.limited).toBe(false);
    expect(project.files.size).toBe(1148); expect(project.files.has("package.json")).toBe(true);
    const plan = planSource(project), segments = plan.flat();
    expect(plan.length).toBeGreaterThan(6);
    for (const [path, source] of project.files) {
      const parts = segments.filter(s => s.path === path).sort((a,b)=>a.from-b.from);
      expect(parts[0]!.from).toBe(0); expect(parts.at(-1)!.to).toBe(source.length);
      for (let i=1;i<parts.length;i++) expect(parts[i]!.from).toBe(parts[i-1]!.to);
    }
    expect(plan[0]![0]!.path).toBe("package.json");
    const report = newReport(root,"test"), supplied = new Set<string>();
    const client: AgentClient = { async run<T>(o: AgentOptions<T>) {
      await o.beforeRequest?.();
      for (const match of o.prompt.matchAll(/^SOURCE (.+) · lines /gm)) supplied.add(match[1]!);
      o.onFinish?.("completed");
      return o.schema.parse(withReviews(o.name === "Recon" ? recon : { findings: [] }, o.prompt));
    } };
    await scan({report,store:new Store(root, join(root, ".openhack")),client,steps:8,workers:4,signal:AbortSignal.timeout(15000),onChange(){}});
    expect(report.state).toBe("complete"); expect(supplied.size).toBe(1148);
    expect(supplied.has("file-1146.ts")).toBe(true); expect(report.readFiles.length).toBe(1148);
    expect(coverageSummary(report).completed).toBe(plan.length);
  } finally { await rm(root,{recursive:true,force:true}); }
}, 20000);

test("a structured result on the final round is complete", async () => {
  const root = await mkdtemp(join(tmpdir(), "openhack-limit-"));
  try {
    await writeFile(join(root,"app.ts"),"export const safe = true;");
    const limited = true;
    const transport = async (_url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body));
      const output = limited && body.tools && !body.input.some((i:any)=>i.type === "function_call_output")
        ? [{type:"function_call",name:"list_files",arguments:'{"contains":"","offset":0}',call_id:"c"}]
        : [{type:"message",content:[{type:"output_text",text:JSON.stringify(withReviews(body.text.format.name === "Recon" ? recon : {findings:[]}, body.input[0].content))}]}];
      return Response.json({status:"completed",output});
    };
    const report=newReport(root,"test"),store=new Store(root, join(root, ".openhack")),client=new OpenAIClient("test","test","http://test.invalid",transport);
    await scan({report,store,client,steps:1,signal:new AbortController().signal,onChange(){}});
    expect(report.state).toBe("complete"); expect(coverageSummary(report).limited).toBe(0);
    expect(report.findings).toEqual([]);
  } finally { await rm(root,{recursive:true,force:true}); }
});

test("literal control characters in UTF-8 source do not hide files; minified bundles are excluded", async () => {
  const root = await mkdtemp(join(tmpdir(), "openhack-source-"));
  try {
    await writeFile(join(root,"escape.ts"),"export const sanitize = (s) => s.replace(/\u0000/g, '');");
    await writeFile(join(root,"vendor.min.mjs"),"x".repeat(300000));
    await writeFile(join(root,"binary.ts"),Buffer.alloc(200,0));
    const p=await inventory(root);
    expect(p.files.has("escape.ts")).toBe(true); expect(p.files.has("vendor.min.mjs")).toBe(false);
    expect(p.omissions).toEqual([{path:"binary.ts",reason:"Binary source"}]);
  } finally { await rm(root,{recursive:true,force:true}); }
});

test("coordinator assigns focused recovery agents and stops when recovery makes no progress", async () => {
  for (const recover of [true,false]) {
    const root=await mkdtemp(join(tmpdir(),"openhack-recovery-"));
    try {
      await writeFile(join(root,"app.ts"),"export const safe = true;");
      const report=newReport(root,"test");
      const client:AgentClient={async run<T>(o:AgentOptions<T>){
        await o.beforeRequest?.(); o.onFinish?.("completed");
        if(o.name==="Recon")return o.schema.parse(recon);
        const reviews=reviewed(o.prompt).map(r=>({...r,status:recover && o.name.startsWith("Recover ")?"reviewed":"unreviewed",reason:"Need to trace a guard"}));
        return o.schema.parse({findings:[],reviews});
      }};
      await scan({report,store:new Store(root, join(root, ".openhack")),client,steps:2,workers:4,signal:AbortSignal.timeout(2000),onChange(){}});
      const e=report.execution!;
      expect(e.tasks.filter(t=>t.recoveryOf).length).toBe(3);
      expect(e.tasks.filter(t=>t.role==="research").length).toBe(6);
      expect(report.state).toBe(recover?"complete":"partial");
      expect(coverageSummary(report).planned).toBe(3);
      expect(coverageSummary(report).completed).toBe(recover ? 3 : 0);
      expect(e.events.some(ev=>ev.actor==="coordinator" && ev.text.includes("recovery agents"))).toBe(true);
      if(recover)expect(e.tasks.filter(t=>t.recovered).length).toBe(3);
    } finally {await rm(root,{recursive:true,force:true});}
  }
});

test("a reviewed segment that describes an unfiled defect gets a recovery agent that files it", async () => {
  const root=await mkdtemp(join(tmpdir(),"openhack-unfiled-"));
  try {
    await writeFile(join(root,"orders.ts"),"export async function GET(id: string) {\n  return db.order.findUnique({ where: { id } });\n}\n");
    const report=newReport(root,"test");
    const prompts: Record<string,string[]>={};
    const finding={title:"Any user can read any order",severity:"critical",cwe:"CWE-639",file:"orders.ts",line:2,endLine:2,
      evidence:"return db.order.findUnique({ where: { id } });",summary:"No ownership check",dataFlow:"id from URL to findUnique",impact:"Read any order",remediation:"Scope by owner"};
    const client:AgentClient={async run<T>(o:AgentOptions<T>){
      await o.beforeRequest?.(); o.onFinish?.("completed");
      (prompts[o.name.split(" ")[0]!] ??= []).push(o.prompt);
      if(o.name==="Recon")return o.schema.parse(recon);
      if(o.name.startsWith("Recover "))return o.schema.parse({findings:[finding],reviews:reviewed(o.prompt).map(r=>({...r,defect:"reported"}))});
      if(["Advocacy","Validation","Judgment"].includes(o.name))return o.schema.parse({verdict:"validated",severity:"critical",reason:"Fixture"});
      return o.schema.parse({findings:[],reviews:reviewed(o.prompt).map(r=>({...r,defect:"unreported",reason:"GET returns any order by ID without an ownership check."}))});
    }};
    await scan({report,store:new Store(root, join(root, ".openhack")),client,steps:2,workers:4,signal:AbortSignal.timeout(2000),onChange(){}});
    const e=report.execution!;
    const recovery=e.tasks.filter(t=>t.recoveryOf);
    const parents=e.tasks.filter(t=>t.role==="research" && !t.recoveryOf);
    expect(recovery.length).toBe(parents.length);
    for(const t of recovery){
      expect(t.instruction).toContain("did not report it as a finding");
      expect(t.instruction).toContain("without an ownership check");
    }
    expect(parents.every(t=>t.recovered && t.state==="complete")).toBe(true);
    expect(e.events.some(ev=>ev.text.includes("1 described defect(s) were not filed"))).toBe(true);
    expect(report.findings.map(f=>[f.title,f.severity,f.validation])).toEqual([["Any user can read any order","critical","validated"]]);
    expect(report.state).toBe("complete");
    // Every agent that rates severity gets the same rubric; the proof-of-concept agent rates nothing.
    const graded=Object.entries(prompts).filter(([name])=>name!=="Recon" && name!=="Proof");
    expect(graded.map(([name])=>name)).toEqual(expect.arrayContaining(["Recover","Advocacy","Validation","Judgment"]));
    expect(graded.length).toBeGreaterThan(4);
    for(const [,list] of graded) expect(list.every(p=>p.includes("Severity rubric. critical:"))).toBe(true);
  } finally {await rm(root,{recursive:true,force:true});}
});

test("recovery replaces a parent budget warning with the remaining source blocker", async () => {
  const root=await mkdtemp(join(tmpdir(),"openhack-recovery-summary-"));
  try {
    await writeFile(join(root,"app.ts"),"export const safe = true;");
    const report=newReport(root,"test");
    const client:AgentClient={async run<T>(o:AgentOptions<T>){
      await o.beforeRequest?.();
      if(o.name==="Recon"){o.onFinish?.("completed");return o.schema.parse(recon);}
      const recovery=o.name.startsWith("Recover ");
      o.onFinish?.(recovery?"completed":"tool_limit");
      return o.schema.parse({findings:[],reviews:reviewed(o.prompt).map(r=>({...r,status:"unreviewed",reason:"Required authorization module is absent"}))});
    }};
    await scan({report,store:new Store(root, join(root, ".openhack")),client,steps:2,workers:4,signal:AbortSignal.timeout(2000),onChange(){}});
    expect(report.state).toBe("partial");
    expect(coverageSummary(report).limited).toBe(3);
    expect(report.error).toContain("3 agent(s) left source objectives unreviewed");
    expect(report.error).not.toContain("tool-round limit");
  } finally {await rm(root,{recursive:true,force:true});}
});

test("production entry points take priority over test files containing api/lib paths", async () => {
  const { sourcePriority } = await import("../../../src/harnesses/code-scanning/coverage");
  expect(sourcePriority("app/api/route.ts")).toBeLessThan(sourcePriority("__tests__/api/route.test.ts"));
  expect(sourcePriority("lib/auth.ts")).toBeLessThan(sourcePriority("docs/lib/auth.md"));
});

test("resume retains the saved source assignment plan", async () => {
  const root = await mkdtemp(join(tmpdir(),"openhack-fixed-plan-"));
  try {
    // Keep this fixture above the production packet bound so it still exercises
    // a failed second assignment after packet-size optimizations.
    for(let i=0;i<12;i++) await writeFile(join(root,`source-${i}.ts`),'// content\n'.repeat(1000));
    const report=newReport(root,"test"), store=new Store(root, join(root, ".openhack")); let fail=true;
    const client:AgentClient={async run<T>(o:AgentOptions<T>){
      if(o.name.includes("2/") && fail)throw Error("retry fixture");
      return o.schema.parse(withReviews(o.name==="Recon"?recon:{findings:[]},o.prompt));
    }};
    const run=()=>scan({report,store,client,steps:2,workers:4,signal:AbortSignal.timeout(2000),onChange(){}});
    await run();expect(report.state).toBe("partial");
    const first=report.execution!.tasks.find(t=>t.role==="research")!;
    first.segments!.reverse();const saved=JSON.stringify(first.segments);
    fail=false;await run();expect(report.state).toBe("complete");expect(JSON.stringify(first.segments)).toBe(saved);
  } finally {await rm(root,{recursive:true,force:true});}
});
