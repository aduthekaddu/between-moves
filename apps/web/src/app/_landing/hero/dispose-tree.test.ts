import * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import { disposeTree } from './dispose-tree';

describe('disposeTree', () => {
  it('frees every geometry, material, texture, instance buffer and shadow map in the scene', () => {
    const freed: string[] = [];
    const watch = <T extends { addEventListener(type: 'dispose', run: () => void): void }>(
      name: string,
      resource: T,
    ): T => {
      resource.addEventListener('dispose', () => freed.push(name));
      return resource;
    };
    const map = watch('map', new THREE.Texture());
    const bump = watch('bump', new THREE.Texture());
    const card = watch('card', new THREE.MeshStandardMaterial({ map, bumpMap: bump }));
    const edge = watch('edge', new THREE.MeshStandardMaterial());
    const lines = watch('lines', new THREE.LineBasicMaterial());
    const scene = new THREE.Scene();
    const board = new THREE.Group();
    board.add(
      new THREE.Mesh(watch('frame', new THREE.BoxGeometry()), [card, edge]),
      watch('squares', new THREE.InstancedMesh(new THREE.BoxGeometry(), edge, 2)),
      new THREE.LineSegments(watch('crease', new THREE.BufferGeometry()), lines),
    );
    const lamp = new THREE.SpotLight();
    lamp.shadow.map = watch('shadow map', new THREE.WebGLRenderTarget(1, 1));
    scene.add(board, lamp);

    disposeTree(scene);

    expect(new Set(freed)).toEqual(
      new Set(['map', 'bump', 'card', 'edge', 'lines', 'frame', 'squares', 'crease', 'shadow map']),
    );
  });
});
