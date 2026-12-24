// pnpmfile for stage-sidecar.mjs: a hoisted `pnpm deploy` ignores pnpm-lock.yaml and would ship versions nobody tested.
const fs = require("node:fs");
const path = require("node:path");

const root = path.resolve(__dirname, "..");
const yaml = require(require.resolve("yaml", { paths: [path.join(root, "packages/core")] }));
const { importers, snapshots } = yaml.parse(fs.readFileSync(path.join(root, "pnpm-lock.yaml"), "utf8"));

const withoutPeers = (version) => version.replace(/\(.*$/, "");
const locked = new Map();
for (const [key, { dependencies, optionalDependencies }] of Object.entries(snapshots)) {
  locked.set(withoutPeers(key), { ...dependencies, ...optionalDependencies });
}
for (const [dir, { dependencies = {} }] of Object.entries(importers)) {
  const { name, version } = JSON.parse(fs.readFileSync(path.join(root, dir, "package.json"), "utf8"));
  locked.set(`${name}@${version}`, Object.fromEntries(Object.entries(dependencies).map(([dep, entry]) => [dep, entry.version])));
}

module.exports = {
  hooks: {
    readPackage(pkg) {
      const versions = locked.get(`${pkg.name}@${pkg.version}`) ?? {};
      for (const deps of [pkg.dependencies, pkg.optionalDependencies]) {
        for (const name of Object.keys(deps ?? {})) {
          if (versions[name] && !versions[name].startsWith("link:")) deps[name] = withoutPeers(versions[name]);
        }
      }
      return pkg;
    }
  },
  isLocked: (name, version) => locked.has(`${name}@${version}`)
};
