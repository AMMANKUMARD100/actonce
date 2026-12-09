import assert from "node:assert/strict";
import test from "node:test";
import { classifyProduct } from "./product-nlp.ts";

test("universal product identification across diverse categories", () => {
  const pairs: Array<[string, string, string]> = [
    ["Dell Laptop", "Lenovo Notebook", "laptop"],
    ["Dell Inspiron Laptop", "Lenovo ThinkPad", "laptop"],
    ["Samsung Galaxy Phone", "iPhone 17", "smartphone"],
    ["Lux Soap", "Dove Beauty Bar", "soap"],
    ["Nike Running Shoes", "Adidas Sneakers", "shoes"],
    ["HP Printer", "Canon Inkjet Printer", "printer"],
    ["Sony Headphones", "Bose Wireless Headphones", "headphones"],
    ["Apple AirPods", "Wireless Earbuds", "earbuds"],
    ["Tata Car", "Hyundai Sedan", "car"],
    ["Honda Motorcycle", "Yamaha Motorbike", "motorcycle"],
    ["Wooden Dining Table", "Office Table", "table"],
    ["IKEA Office Chair", "Ergonomic Chair", "chair"],
    ["Basmati Rice", "Organic Rice", "rice"],
    ["Amul Butter", "Salted Butter", "butter"],
    ["Philips Mixer Grinder", "Bosch Mixer Grinder", "mixer grinder"],
  ];

  for (const [a, b, expected] of pairs) {
    const ca = classifyProduct(a);
    const cb = classifyProduct(b);
    assert.equal(ca.coreProduct, expected, `Expected ${a} -> ${expected}, got ${ca.coreProduct}`);
    assert.equal(cb.coreProduct, expected, `Expected ${b} -> ${expected}, got ${cb.coreProduct}`);
  }
});

test("distinguishes core product from accessories sharing a word", () => {
  assert.notEqual(classifyProduct("Laptop").coreProduct, classifyProduct("Laptop Bag").coreProduct);
  assert.notEqual(classifyProduct("iPhone 17").coreProduct, classifyProduct("iPhone 17 Case").coreProduct);
  assert.notEqual(classifyProduct("Phone").coreProduct, classifyProduct("Phone Charger").coreProduct);
  assert.notEqual(classifyProduct("Acoustic Guitar").coreProduct, classifyProduct("Guitar Strap").coreProduct);
});

test("generalizes dynamically to completely unseen product categories", () => {
  assert.equal(
    classifyProduct("Yamaha Acoustic Guitar").coreProduct,
    classifyProduct("Fender Electric Guitar").coreProduct,
  );
  assert.equal(
    classifyProduct("Handcrafted Ceramic Vase").coreProduct,
    classifyProduct("Blue Glass Vase").coreProduct,
  );
  assert.equal(
    classifyProduct("Prestige Electric Kettle").coreProduct,
    classifyProduct("Havells Steel Kettle").coreProduct,
  );
  assert.equal(
    classifyProduct("Decathlon Yoga Mat").coreProduct,
    classifyProduct("Rubber Exercise Mat").coreProduct,
  );
  assert.equal(
    classifyProduct("Pedigree Dog Food").coreProduct,
    classifyProduct("Royal Canin Dog Food").coreProduct,
  );
});

test("marks empty or ambiguous codes as uncertain", () => {
  assert.equal(classifyProduct("").method, "uncertain");
  assert.equal(classifyProduct("12345").method, "uncertain");
  assert.equal(classifyProduct("x99").method, "uncertain");
});
