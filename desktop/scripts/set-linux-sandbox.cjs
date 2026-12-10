"use strict";

const fs = require("node:fs");
const path = require("node:path");

module.exports = ({ electronPlatformName, appOutDir }) => {
  if (electronPlatformName === "linux") fs.chmodSync(path.join(appOutDir, "chrome-sandbox"), 0o4755);
};
