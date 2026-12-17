// The one Open Factory Spec revision this inspector accepts. The schema files under
// schemas/open-factory/0.2.0/ are byte-for-byte upstream copies; their digests are pinned here and
// in PROVENANCE.json, and the evaluator refuses to load a file whose bytes differ.

export const OPEN_FACTORY_SPEC_VERSION = "0.2.0" as const;

export interface OpenFactorySpecPin {
  readonly specVersion: typeof OPEN_FACTORY_SPEC_VERSION;
  readonly repository: string;
  readonly revision: string;
  readonly specUrl: string;
  readonly specSha256: string;
  readonly license: { readonly spdx: "MIT"; readonly copyright: string; readonly sha256: string };
  /** Package-relative directory holding the pinned schemas, LICENSE and PROVENANCE.json. */
  readonly schemaDirectory: string;
  /** sha256 of each pinned schema file, keyed by upstream file name. */
  readonly schemas: Readonly<Record<OpenFactorySchemaFile, string>>;
}

export type OpenFactorySchemaFile =
  | "automation.schema.json"
  | "benchmark-suite.schema.json"
  | "benchmark-task.schema.json"
  | "common.schema.json"
  | "factory.schema.json"
  | "runner.schema.json"
  | "scorer.schema.json"
  | "webhook.schema.json"
  | "worker.schema.json";

const REVISION = "b1eb020dfc8de1c475c6bfdc8d2a9b6274370785";

export const OPEN_FACTORY_SPEC_PIN: OpenFactorySpecPin = Object.freeze({
  specVersion: OPEN_FACTORY_SPEC_VERSION,
  repository: "https://github.com/warpdotdev/open-factory-spec",
  revision: REVISION,
  specUrl: `https://github.com/warpdotdev/open-factory-spec/blob/${REVISION}/SPEC.md`,
  specSha256: "94088875d5f4f7112679ceeaf5a040db5d263d834768f74d1c0ad0f0171d4e39",
  license: Object.freeze({
    spdx: "MIT" as const,
    copyright: "Copyright (c) 2026 Warp",
    sha256: "b6686c85488c50963919885a98bb86ad7e10fe1b60139b98149fe9fad488c7c8",
  }),
  schemaDirectory: "schemas/open-factory/0.2.0",
  schemas: Object.freeze({
    "automation.schema.json": "b85cd16aa667949d6de2eac0239181913cdb9f250f6dc6045a7006d0aa615838",
    "benchmark-suite.schema.json": "e33fc1e0285d1647b41a851111d38237f71672ab731c2eb51afcabe297db8228",
    "benchmark-task.schema.json": "c1b4746c396abc77f00bf6d7065925dfc06b9d8b92fd3576c84de488ecd159c7",
    "common.schema.json": "46faa1865fd5e493d53fa291c92b37a7a9a7a896f385669113e72e930696e12b",
    "factory.schema.json": "22289c9635e508a0ba903f874441e344ada3ea1d974c027f8b63d61da2a2ec4d",
    "runner.schema.json": "fa866cedd236eaccecb0112a16c2a6097201fb6ebd5dd47ca2ed66319d004a42",
    "scorer.schema.json": "9d9987075f232d837f9b9d23913bdfee9f4263f96bfc575a67a5f8665aa8c940",
    "webhook.schema.json": "35e284d85deaa48c15f4c5a5063e1b3df1d5cfa52b3c14834f74b1fb8908b2bc",
    "worker.schema.json": "22eedc037b23962d0a9cba5c6f4808b8d9f225da9e639e05b8abc77bfe822739",
  }),
});
