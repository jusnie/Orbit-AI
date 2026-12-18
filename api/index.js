'use strict';
/** Vercel serverless entry at /api — all /api/* is rewritten here
 *  (see vercel.json): multi-segment paths like /api/v1/... were 404ing
 *  at the platform router before reaching api/[...slug].js. */
module.exports = require('../gateway/app.js');
