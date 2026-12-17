import assert from 'node:assert/strict';
import {test} from 'node:test';
import {finderDisclosure, uniqueFinderFolder} from './finder-rows.mjs';

const tree=`- [0] AXWindow "fixture"
  - [1] AXOutline (sidebar)
    - [2] AXRow
      - [3] AXTextField = "BranchOne" [actions=[open]]
      - [4] AXDisclosureTriangle [id=shared actions=[press]]
  - [5] AXOutline (list view) [id=ListView]
    - [6] AXRow
      - AXCell
        - [7] AXTextField = "BranchOne" [actions=[open]]
      - [8] AXDisclosureTriangle [id=shared actions=[press]]
    - [9] AXRow
      - [10] AXTextField = "BranchTwo" [actions=[open]]
      - [11] AXDisclosureTriangle [id=shared actions=[press]]
    - [12] AXRow
      - [13] AXTextField = "Leaf-example" [actions=[open]]
  - [14] AXToolbar
    - [15] AXDisclosureTriangle [id=shared actions=[press]]`;

test('disclosure is bound to the named row in the List outline, not the shared ID',()=>{
  assert.equal(finderDisclosure(tree,'BranchOne'),8);
  assert.equal(finderDisclosure(tree,'BranchTwo'),11);
  assert.equal(finderDisclosure(tree,'Leaf-example'),undefined);
  assert.equal(uniqueFinderFolder(tree,'Leaf-example'),true);
});
test('ambiguous parent names, ambiguous children, disabled actions and wrong view fail closed',()=>{
  assert.equal(finderDisclosure(tree.replace('"BranchTwo"','"BranchOne"'),'BranchOne'),undefined);
  assert.equal(finderDisclosure(tree.replace('[8] AXDisclosureTriangle','[18] AXDisclosureTriangle [actions=[press]]\n      - [8] AXDisclosureTriangle'),'BranchOne'),undefined);
  assert.equal(finderDisclosure(tree.replace('[8] AXDisclosureTriangle [','[8] AXDisclosureTriangle [enabled=false '),'BranchOne'),undefined);
  assert.equal(finderDisclosure(tree.replace('(list view)','(sidebar)'),'BranchOne'),undefined);
});
