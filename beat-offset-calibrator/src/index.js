'use strict';

const device = require('./device');
const clock = require('./clock');
const model = require('./model');
const calibrator = require('./calibrator');
const scenarios = require('./scenarios');
const judge = require('./judge');
const review = require('./review');
const blindchart = require('./blindchart');

module.exports = {
  ...device,
  clock,
  model,
  ...calibrator,
  scenarios,
  ...judge,
  ...review,
  ...blindchart,
};
