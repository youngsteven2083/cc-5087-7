'use strict';

// 旧格式（有固定延迟的校准音）读取与版本识别入口。
// 具体实现集中在 ./migration（整帧->采样数迁移、按生效区段重算、版本识别）。
module.exports = require('./migration');
