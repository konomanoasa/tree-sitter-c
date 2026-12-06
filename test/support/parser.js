import C from "@konomanoasa/tree-sitter-c";
import Parser from "tree-sitter";

export function createParser() {
  const parser = new Parser();
  parser.setLanguage(C);
  return parser;
}

function point(source, index) {
  const prefix = source.slice(0, index);
  return {
    row: prefix.split("\n").length - 1,
    column: index - prefix.lastIndexOf("\n") - 1,
  };
}

export function editTree(tree, source, index, oldLength, replacement) {
  const oldEnd = index + oldLength;
  const newEnd = index + replacement.length;
  const updated = source.slice(0, index) + replacement + source.slice(oldEnd);
  tree.edit({
    startIndex: index,
    oldEndIndex: oldEnd,
    newEndIndex: newEnd,
    startPosition: point(source, index),
    oldEndPosition: point(source, oldEnd),
    newEndPosition: point(updated, newEnd),
  });
  return updated;
}
