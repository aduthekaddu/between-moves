import * as THREE from 'three';

/** Give back the GPU memory of a whole scene. three.js frees nothing by itself on unmount. */
export function disposeTree(root: THREE.Object3D): void {
  root.traverse((node) => {
    const { geometry, material } = node as Partial<THREE.Mesh>;
    geometry?.dispose();
    for (const each of [material ?? []].flat()) {
      for (const value of Object.values(each)) {
        if (value instanceof THREE.Texture) value.dispose();
      }
      each.dispose();
    }
    if (node instanceof THREE.InstancedMesh || node instanceof THREE.Light) node.dispose();
  });
}
