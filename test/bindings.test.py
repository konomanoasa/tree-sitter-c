import unittest
from importlib.resources import files
from types import CapsuleType

import tree_sitter_c

from tree_sitter import Language, Parser, Query, QueryCursor


class BindingsTest(unittest.TestCase):
    def test_macro_definition_and_packaged_highlight_query(self):
        capsule = tree_sitter_c.language()
        self.assertIsInstance(capsule, CapsuleType)
        language = Language(capsule)
        self.assertEqual(language.name, "c")
        source = b"#define N 2\nint a[N];\n"
        tree = Parser(language).parse(source)
        self.assertEqual(tree.root_node.type, "translation_unit")
        self.assertEqual(tree.root_node.text, source)
        self.assertFalse(tree.root_node.has_error)
        query = Query(language, tree_sitter_c.HIGHLIGHTS_QUERY)
        captures = QueryCursor(query).captures(tree.root_node)
        self.assertEqual([n.text for n in captures["constant.macro"]], [b"N"])
        package = files(tree_sitter_c)
        self.assertTrue(package.joinpath("py.typed").is_file())
        self.assertTrue(package.joinpath("binding.pyi").is_file())


if __name__ == "__main__":
    unittest.main()
