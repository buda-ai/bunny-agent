#!/usr/bin/env node
/**
 * Build the BunnyAgent image on Daytona (Daytona v0 called it a snapshot)
 *
 * Daytona builds it from the published Docker image and, optionally, the files
 * of a template. This needs neither Docker nor the Daytona CLI.
 *
 * Usage (from project root):
 *   pnpm exec tsx docker/bunny-agent-claude/build-daytona-snapshot.ts [options]
 *
 * Or from script directory:
 *   npx tsx build-daytona-snapshot.ts [options]
 *
 * Options:
 *   --name <name>        Snapshot name (default: vikadata/bunny-agent:0.1.0)
 *   --image <image>      Published Docker image to start from
 *                        (default: vikadata/bunny-agent:<version of apps/runner-cli>)
 *   --template <name>    Include a template from the templates directory (e.g., researcher)
 *   --force              Delete existing snapshot before creating
 *
 * Requires:
 *   - DAYTONA_API_KEY in .env or environment
 *   - @daytona/sdk installed (use workspace dependency)
 */

import "dotenv/config";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Daytona } from "@daytona/sdk";
import {
  ImageBuilder,
  ImageNameTakenError,
  NotFoundError,
} from "@daytona/sdk/v2";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

/** For the build itself, and before that for a free builder */
const BUILD_TIMEOUT_SECONDS = 30 * 60;

/** The Docker image that was released together with this version of the repo. */
function getPublishedImage(): string {
  const packageJson = resolve(REPO_ROOT, "apps/runner-cli/package.json");
  const { version } = JSON.parse(readFileSync(packageJson, "utf8"));
  return `vikadata/bunny-agent:${version}`;
}

// Parse command line arguments
function parseArgs() {
  // Read IMAGE_TAG from .env (loaded by dotenv/config)
  const imageTag = process.env.IMAGE_TAG || "0.1.0";
  const imageName = process.env.IMAGE_NAME || "vikadata/bunny-agent";

  const args: {
    name: string;
    image: string;
    template: string | null;
    force: boolean;
  } = {
    // Snapshot name includes version with colon: vikadata/bunny-agent:0.1.0
    name: `${imageName}:${imageTag}`,
    image: getPublishedImage(),
    template: null,
    force: false,
  };

  for (let i = 2; i < process.argv.length; i++) {
    const arg = process.argv[i];
    if (arg === "--name" && i + 1 < process.argv.length) {
      args.name = process.argv[++i];
    } else if (arg === "--image" && i + 1 < process.argv.length) {
      args.image = process.argv[++i];
    } else if (arg === "--template" && i + 1 < process.argv.length) {
      args.template = process.argv[++i];
    } else if (arg === "--force") {
      args.force = true;
    } else if (arg === "--help" || arg === "-h") {
      console.log(`
Usage: npx tsx build-daytona-snapshot.ts [options]

Options:
  --name <name>       Snapshot name (default: ${args.name})
  --image <image>     Published Docker image to start from (default: ${args.image})
  --template <name>   Include a template from the templates directory (e.g., researcher)
  --force             Delete existing snapshot before creating
  --help, -h          Show this help message

Environment:
  DAYTONA_API_KEY   Required. Get from https://app.daytona.com/dashboard/keys
`);
      process.exit(0);
    }
  }

  return args;
}

async function main() {
  const { name, image, template, force } = parseArgs();
  // Daytona image names have no "/" or ":". DaytonaSandbox translates its
  // `snapshot` option in the same way.
  const imageName = name.replace(/[^\w.-]/g, "-");

  // Check for API key
  if (!process.env.DAYTONA_API_KEY) {
    console.error("Error: DAYTONA_API_KEY not found in environment");
    console.error("Please set it in .env file or export it:");
    console.error("  export DAYTONA_API_KEY=dtn_***");
    process.exit(1);
  }

  console.log("📦 Daytona Snapshot Builder");
  console.log("===========================");
  console.log(`  Snapshot: ${name}`);
  console.log(`  Daytona image: ${imageName}`);
  console.log(`  From: ${image}`);
  console.log(`  Template: ${template ?? "none"}`);
  console.log(`  Force: ${force}`);
  console.log("");

  const { images } = new Daytona().v2;

  if (force) {
    try {
      await images.delete(imageName);
      console.log("🗑️  Deleted the existing image");
    } catch (error: unknown) {
      if (!(error instanceof NotFoundError)) {
        throw error;
      }
    }
  }

  let builder = ImageBuilder.fromRegistry(image);
  if (template) {
    // DaytonaSandbox copies the files from here to the workdir, which can be a volume
    builder = builder.addLocalDir(
      resolve(REPO_ROOT, "templates", template),
      "/opt/bunny-agent/templates",
    );
  }

  console.log("🚀 Building on Daytona...");
  try {
    const { id } = await images.build(builder, {
      name: imageName,
      createTimeoutSeconds: BUILD_TIMEOUT_SECONDS,
    });
    const built = await images.get(id, {
      wait: "ready",
      timeoutSeconds: BUILD_TIMEOUT_SECONDS,
    });
    if (built.status !== "ready") {
      throw new Error(`Image build ${built.status}: ${built.error} (${id})`);
    }
    console.log("");
    console.log("✅ Snapshot created successfully!");
    console.log(`   ID: ${id}`);
    console.log("");
    console.log("You can now use this snapshot in BunnyAgent:");
    console.log(`   snapshot: "${name}"`);
  } catch (error: unknown) {
    if (!(error instanceof ImageNameTakenError)) {
      throw error;
    }
    console.error("");
    console.error("❌ A different snapshot with this name already exists.");
    console.error("Try:");
    console.error(`  1. Use --force to delete and recreate`);
    console.error(`  2. Use a different name`);
    process.exit(1);
  }
}

main().catch((error) => {
  console.error("Fatal error:", error);
  process.exit(1);
});
