'use strict';
// Servidor local para testar: npm start  →  http://localhost:3000
require('node:http').createServer((req, res) => require('./app.js').handler(req, res)).listen(+process.env.PORT || 3000, () => console.log('Tile Jumper em http://localhost:' + (+process.env.PORT || 3000)));
