// Flows Code node sandbox prelude, part 4 of 4: the item surface.
// NOT imported by the host — its source text is installed INSIDE the
// sandbox's vm context by code-node-runner.js, AFTER the context setup has
// installed __items (the incoming items, JSON-parsed inside the context)
// and __nowMs (the run's clock). Everything here is context-realm.
var $input = {
  all: function () { return __items; },
  first: function () { return __items[0]; },
  last: function () { return __items[__items.length - 1]; },
  item: __items[0]
};
var $json = __items.length && __items[0] && __items[0].json ? __items[0].json : {};
var $itemIndex = 0;
function $item(i) { return __items[i || 0]; }
var items = __items;
var $now = new DateTime(__nowMs, 'UTC');
var $today = $now.startOf('day');
