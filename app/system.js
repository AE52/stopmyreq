// Picks the OS specific integration (system proxy, process lookup, pausing Chrome).
module.exports = process.platform === 'win32' ? require('./system-win') : require('./system-mac');
