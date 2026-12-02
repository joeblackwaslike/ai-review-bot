require("node:fs").writeFileSync("/tmp/markers/plugin-loaded", "loaded");
module.exports = () => ({ create: (info) => info.languageService });
