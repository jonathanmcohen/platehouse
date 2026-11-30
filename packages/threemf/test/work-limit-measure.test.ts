// Temporary: logs how long a read takes to reach the parsing work limit.
import { expect, it } from "vitest";
import { PlateMeshError, readPlateMesh } from "../src/index.js";
import { buildZip, writeTmp } from "./support/fixture-builder.js";
import { boxMesh, buildItem, meshObject, modelXml, settingsXml } from "./support/plate-models.js";

it("measures a read that ends on parsing work", async () => {
  const tag = `<x ${"a".repeat(1_048_000)}/>`;
  const xml = modelXml([meshObject(1, boxMesh(10))], [buildItem(1)]).replace(
    "</resources>",
    `${tag.repeat(250)}</resources>`,
  );
  const path = writeTmp(
    buildZip([
      { name: "3D/3dmodel.model", data: xml },
      {
        name: "Metadata/model_settings.config",
        data: settingsXml([{ id: 1 }], [{ index: 1, instances: [[1, 0]] }]),
      },
    ]),
  );
  const started = performance.now();
  let message = "";
  try {
    await readPlateMesh(path, 1);
  } catch (err) {
    if (!(err instanceof PlateMeshError)) throw err;
    message = err.message;
  }
  console.info(`parsing work limit: ${Math.round(performance.now() - started)} ms`);
  expect(message).toContain("parsing work");
}, 120_000);
