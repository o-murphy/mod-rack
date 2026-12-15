import test from "node:test";
import assert from "node:assert/strict";
import { labelFromUri, newLabel, appendCoords, catText, filterCatalog, knownTypes, uploadFileType } from "../src/js/picker.js";

test("labelFromUri", () => {
  assert.equal(labelFromUri("http://moddevices.com/plugins/mod-devel/DS1"), "DS1");
  assert.equal(labelFromUri("http://distrho.sf.net/plugins/MVerb#preset"), "MVerb");
  assert.equal(labelFromUri("http://x/Big-Muff Pi/"), "Big_Muff_Pi");
});

test("newLabel: label + 8 random chars", () => {
  const l = newLabel("http://x/DS1", () => 0);
  assert.equal(l, "DS1_AAAAAAAA");
  assert.match(newLabel("http://x/DS1"), /^DS1_[A-Za-z0-9]{8}$/);
});

test("appendCoords: after the last slot, or the base position", () => {
  assert.deepEqual(appendCoords([]), [150, 100]);
  assert.deepEqual(appendCoords([{ x: 150, y: 100 }, { x: 720, y: 140 }]), [720 + 500 + 70, 140]);
});

test("catText and filterCatalog", () => {
  assert.equal(catText({ category: ["Reverb", "Delay"] }), "Reverb, Delay");
  assert.equal(catText({ category: "Fuzz" }), "Fuzz");
  assert.equal(catText({}), "");
  const cat = [
    { uri: "u:b", name: "Beta", brand: "ACME", category: ["Reverb"] },
    { uri: "u:a", name: "Alpha", brand: "Foo", category: ["Delay"] },
    { uri: "u:c", name: "Gamma", brand: "ACME", category: [] },
  ];
  assert.deepEqual(filterCatalog(cat, "", null).map((e) => e.name), ["Alpha", "Beta", "Gamma"]);
  assert.deepEqual(filterCatalog(cat, "acme", null).map((e) => e.name), ["Beta", "Gamma"]);
  assert.deepEqual(filterCatalog(cat, "delay", null).map((e) => e.name), ["Alpha"]);
  // plugins the router would drop go last
  assert.deepEqual(filterCatalog(cat, "", new Set(["u:c", "u:b"])).map((e) => e.name), ["Beta", "Gamma", "Alpha"]);
});

test("file types", () => {
  assert.deepEqual(knownTypes({ fileTypes: ["nammodel", "weird", "ir"] }), ["nammodel", "ir"]);
  assert.equal(uploadFileType("amp.nam", ["nammodel", "ir"]), "nammodel");
  assert.equal(uploadFileType("cab.wav", ["cabsim", "ir"]), "cabsim");          // no known extension: the first type
  assert.equal(uploadFileType("amp.nam", ["ir"]), "ir");                        // the parameter does not accept .nam
  assert.equal(uploadFileType("x.wav", []), undefined);
});
