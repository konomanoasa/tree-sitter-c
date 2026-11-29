import C from "@konomanoasa/tree-sitter-c";
import Parser from "tree-sitter";

export function createParser() {
  const parser = new Parser();
  parser.setLanguage(C);
  return parser;
}
