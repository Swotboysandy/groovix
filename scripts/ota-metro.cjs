const fs = require('fs');
const path = require('path');
const config = require('../metro.config.js');

// Existing APKs lack these drawables. Include them in the signed update.
const folder = path.resolve(__dirname, '../src/assets/home-promos');
const out = path.resolve(__dirname, '../artifacts/ota');
const images = new Map();
for (const file of fs.readdirSync(folder).filter(name => name.endsWith('.webp'))) {
    const target = path.join(out, file + '.js');
    const data = fs.readFileSync(path.join(folder, file)).toString('base64');
    fs.writeFileSync(target, "module.exports={uri:'data:image/webp;base64," + data + "'};");
    images.set('../assets/home-promos/' + file, target);
}
config.resolver.resolveRequest = (context, name, platform) => {
    const filePath = images.get(name);
    return filePath ? { type: 'sourceFile', filePath } : context.resolveRequest(context, name, platform);
};
module.exports = config;
