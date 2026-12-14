import { MToonMaterial, VRMLoaderPlugin, VRMUtils, type VRM, type VRMHumanBoneName } from '@pixiv/three-vrm'
import { Euler, Mesh, Quaternion, Vector3, type Material, type Object3D } from 'three'
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js'
import { clamp } from '../../shared/math.ts'
import type { Side, Vec3 } from '../../shared/motion.ts'
import { limitWrist, palmRotation, shareTwist, solveArm, type Arm } from './arm-rotation.ts'
import { VOWELS, type Vowels } from './face-shapes.ts'
import type { HandPose } from './hand-filter.ts'
import { applyRestFix, restFixes, type RestFix } from './rest-pose.ts'

/** 1 コマ分の姿勢。角度はラジアン、座標は x=本人の左 / y=上 / z=手前 */
export interface Pose {
  yaw: number
  pitch: number
  roll: number
  bodyYaw: number
  bodyPitch: number
  bodyRoll: number
  /** メートル */
  lift: number
  gazeYaw: number
  gazePitch: number
  blinkLeft: number
  blinkRight: number
  browInner: number
  browOuterLeft: number
  browOuterRight: number
  browDownLeft: number
  browDownRight: number
  vowels: Vowels
  /** 追っていないときは null */
  leftHand: HandPose | null
  rightHand: HandPose | null
}

/**
 * 出し入れできる持ち物。VRM のノードの extras.ovrcerlayProp に
 * { name, hand: 'left' | 'right', grip: { IndexProximal: [x, y, z, w], … } } を書いておくと使える。
 * grip は握ったときの指の回転 (正規化ボーン。A ポーズのモデルでも、T ポーズにしたときの値を書く)
 */
interface Prop {
  name: string
  hand: Side
  node: Object3D
  grip: Map<string, Quaternion>
}
interface MorphTarget {
  mesh: Mesh
  index: number
  /** VRM の表情からも動かされるか (その場合は毎フレーム加算し直す) */
  shared: boolean
}
interface BoneSlot {
  node: Object3D | null
  fix?: RestFix
}
interface FingerBone extends BoneSlot {
  gripKey: string
}
interface ArmNodes {
  shoulder: Object3D | null
  upper: BoneSlot
  lower: BoneSlot
  hand: BoneSlot
  fingers: FingerBone[]
  thumb: FingerBone[]
}

// 毎フレーム呼ばれるため、一時オブジェクトはモジュール内で使い回す
const q1 = new Quaternion()
const q2 = new Quaternion()
const q3 = new Quaternion()
const qShoulder = new Quaternion()
const qArmParent = new Quaternion()
const qBodyInv = new Quaternion()
const qRestUpper = new Quaternion()
const qRestLower = new Quaternion()
const qRestWrist = new Quaternion()
const vUpper = new Vector3()
const vLower = new Vector3()
const identity = new Quaternion()
const euler = new Euler()

const HIDDEN_EXPRESSIONS = new Set<string>([
  ...VOWELS, 'blink', 'blinkLeft', 'blinkRight', 'lookUp', 'lookDown', 'lookLeft', 'lookRight', 'neutral'
])
/** 持ち物を胸の前で持つ腕。左手の向きで書き、右手は x を反転する。across は小指から人差し指への向きで、持ち物の上になる */
const HOLD = { upper: [0.1, -0.25, 0.08], lower: [-0.04, 0.14, 0.2], forward: [-0.5, 0.2, 0.84], across: [0, 1, 0] } satisfies Record<string, Vec3>
const FINGERS = ['Index', 'Middle', 'Ring', 'Little'] as const
const FINGER_JOINTS = ['Proximal', 'Intermediate', 'Distal'] as const
const THUMB_JOINTS = ['Metacarpal', 'Proximal', 'Distal'] as const
const BROW_UP = /brow.*(up|raise)|BRW_Surprised|mayu.*(up|ue)|眉.*上|^上$/i
/** 眉を上げるモーフがないモデルで代わりに使う、困り眉 */
const BROW_WORRIED = /BRW_Sorrow|^困る$/i
const BROW_DOWN = /brow.*(down|lower|angry)|BRW_Angry|mayu.*(down|sh?ita)|眉.*下|^下$/i

function buildRestArm(side: Side): Arm {
  const s = side === 'left' ? 1 : -1
  const turn = (x: number, y: number, z: number) => new Quaternion().setFromEuler(new Euler(x, y, z, 'YXZ'))
  return { upper: turn(0, 0, -1.22 * s), lower: turn(0, -0.22 * s, 0), wrist: turn(0, 0, -0.08 * s) }
}

function buildHeldArm(side: Side): Arm {
  const s = side === 'left' ? 1 : -1
  const to = ([x, y, z]: Vec3) => new Vector3(x * s, y, z)
  return limitWrist(
    solveArm(side, identity, to(HOLD.upper), to(HOLD.lower), palmRotation(side, to(HOLD.forward), to(HOLD.across)))
  )
}

const REST_ARM: Record<Side, Arm> = { left: buildRestArm('left'), right: buildRestArm('right') }
const HELD_ARM: Record<Side, Arm> = { left: buildHeldArm('left'), right: buildHeldArm('right') }

function findProp(root: Object3D): Prop | null {
  let found: Prop | null = null
  root.traverse((node) => {
    const data = node.userData.ovrcerlayProp as { name?: unknown; hand?: unknown; grip?: unknown } | undefined
    if (found || !data || (data.hand !== 'left' && data.hand !== 'right')) return
    const grip = new Map<string, Quaternion>()
    for (const [joint, q] of Object.entries(data.grip ?? {})) {
      if (Array.isArray(q) && q.length === 4 && q.every(Number.isFinite)) {
        grip.set(data.hand + joint, new Quaternion(...(q as [number, number, number, number])).normalize())
      }
    }
    found = { name: typeof data.name === 'string' && data.name ? data.name : '持ち物', hand: data.hand, node, grip }
  })
  return found
}

/**
 * lilToon の「輪郭線を奥へずらす」設定を再現する。MToon にはなく、口の中の輪郭線が顔を突き抜けて見えることがある。
 * 値は Unity 用の書き出しツールが、マテリアルの extras に書き込んでいる
 */
function pushOutlinesBack(root: Object3D) {
  const done = new Set<Material>()
  root.traverse((o) => {
    if (!(o instanceof Mesh)) return
    for (const m of [o.material].flat() as Material[]) {
      const bias = Number(m.userData.ovrcerlayOutlineBias)
      if (!(m instanceof MToonMaterial) || !m.isOutline || !(bias > 0) || done.has(m)) continue
      done.add(m)
      // 画面上の位置は変えず、奥行きだけをずらす
      m.vertexShader = m.vertexShader.replace(
        /}\s*$/,
        `  float outlineDepth = gl_Position.w + ${Math.min(bias, 0.1).toFixed(5)};
  gl_Position.z = ( projectionMatrix[ 3 ].z - projectionMatrix[ 2 ].z * outlineDepth ) / outlineDepth * gl_Position.w;
}`
      )
      m.needsUpdate = true
    }
  })
}

export class Avatar {
  readonly vrm: VRM
  readonly root: Object3D
  readonly name: string
  readonly version: string
  readonly headHeight: number
  /** 操作パネルに出す表情。標準名 surprised は VRM0 の独自表情も探して割り当てる */
  readonly expressions: string[]
  readonly browSupport: boolean
  readonly prop: Prop | null

  private readonly legacy: boolean
  private readonly surprised: string | undefined
  private readonly hasSplitBlink: boolean
  private readonly browExpressions: { key: keyof Pick<Pose, 'browInner' | 'browOuterLeft' | 'browOuterRight' | 'browDownLeft' | 'browDownRight'>; name: string }[] = []
  private browUp: MorphTarget[] = []
  private browDown: MorphTarget[] = []
  private readonly hips: Object3D | null
  private readonly hipsRestY: number
  private readonly liftScale: number
  private readonly spineChain: { node: Object3D; ratio: number }[]
  private readonly neck: Object3D | null
  private readonly head: Object3D | null
  private readonly arms: Record<Side, ArmNodes>
  private readonly weights = new Map<string, number>()
  private readonly bodyQuat = new Quaternion()
  /** 前腕と手首のひねり */
  private readonly twist = { left: 0, right: 0 }
  /** 持ち物を構えている度合い */
  private holdWeight = 0

  static async load(data: ArrayBuffer): Promise<Avatar> {
    const loader = new GLTFLoader()
    loader.register((parser) => new VRMLoaderPlugin(parser))
    const gltf = await loader.parseAsync(data, '').catch((error: unknown) => {
      throw new Error(`VRM を読み込めません。ファイルが壊れている可能性があります (${error instanceof Error ? error.message : error})`)
    })
    const vrm = gltf.userData.vrm as VRM | undefined
    if (!vrm) throw new Error('VRM の情報が含まれていないファイルです')
    VRMUtils.removeUnnecessaryVertices(gltf.scene)
    VRMUtils.combineSkeletons(gltf.scene)
    VRMUtils.rotateVRM0(vrm)
    return new Avatar(vrm)
  }

  private constructor(vrm: VRM) {
    this.vrm = vrm
    this.root = vrm.scene
    const { meta } = vrm
    this.legacy = meta.metaVersion === '0'
    this.name = (meta.metaVersion === '0' ? meta.title : meta.name) || '名称未設定'
    this.version = this.legacy ? 'VRM 0.x' : 'VRM 1.0'

    // 揺れもの・大きな動きで、画面内にあるメッシュが消えるのを防ぐ
    this.root.traverse((o) => (o.frustumCulled = false))
    pushOutlinesBack(this.root)
    this.root.updateWorldMatrix(true, true)
    this.hips = this.bone('hips')
    this.hipsRestY = this.hips?.position.y ?? 0
    this.neck = this.bone('neck')
    this.head = this.bone('head')
    // 正規化ボーンは基準姿勢で回転がないので、ローカル位置がそのまま親からの向きになる
    const restFix = restFixes((name) => {
      const p = this.bone(name)?.position.clone()
      if (p && this.legacy) p.set(-p.x, p.y, -p.z)
      return p ?? null
    })
    const height = this.head?.getWorldPosition(new Vector3()).y ?? 0
    // 原点が足元にないモデルでも、カメラが後ろへ回り込まないようにする
    this.headHeight = height > 0.05 && Number.isFinite(height) ? height : 1.4
    this.liftScale = this.headHeight / 1.4

    const spine = this.bone('spine')
    const chest = this.bone('chest')
    const upperChest = this.bone('upperChest')
    this.spineChain = []
    if (spine) this.spineChain.push({ node: spine, ratio: chest ? 0.4 : 1 })
    if (chest) this.spineChain.push({ node: chest, ratio: upperChest ? 0.35 : 0.6 })
    if (chest && upperChest) this.spineChain.push({ node: upperChest, ratio: 0.25 })

    const slot = (name: string): BoneSlot => ({ node: this.bone(name), fix: restFix.get(name) })
    const buildArmNodes = (side: Side): ArmNodes => ({
      shoulder: this.bone(`${side}Shoulder`),
      upper: slot(`${side}UpperArm`),
      lower: slot(`${side}LowerArm`),
      hand: slot(`${side}Hand`),
      fingers: FINGERS.flatMap((name) =>
        FINGER_JOINTS.map((joint) => {
          const key = `${side}${name}${joint}`
          return { node: this.bone(key), fix: restFix.get(key), gripKey: key }
        })
      ),
      thumb: THUMB_JOINTS.map((joint) => {
        const key = `${side}Thumb${joint}`
        return { node: this.bone(key), fix: restFix.get(key), gripKey: key }
      })
    })
    this.arms = { left: buildArmNodes('left'), right: buildArmNodes('right') }

    const names = (vrm.expressionManager?.expressions ?? []).map((e) => e.expressionName)
    this.hasSplitBlink = names.includes('blinkLeft') && names.includes('blinkRight')
    this.surprised = names.find((n) => n === 'surprised') ?? names.find((n) => /surprise|驚|びっくり/i.test(n))
    this.expressions = [
      ...(this.surprised ? ['surprised'] : []),
      ...names.filter((n) => !HIDDEN_EXPRESSIONS.has(n) && n !== this.surprised && !/^(brow|eye|jaw|mouth|cheek|nose|tongue)[A-Z]/i.test(n))
    ]
    this.findBrows(names)
    this.prop = findProp(this.root)
    this.browSupport = this.browExpressions.length > 0 || this.browUp.length > 0 || this.browDown.length > 0

    if (vrm.lookAt) vrm.lookAt.autoUpdate = false
  }

  /** VRM の標準表情には眉がないので、パーフェクトシンク用の表情か、眉のモーフを名前から探す */
  private findBrows(names: string[]) {
    const map: [string, keyof Pick<Pose, 'browInner' | 'browOuterLeft' | 'browOuterRight' | 'browDownLeft' | 'browDownRight'>][] = [
      ['browInnerUp', 'browInner'],
      ['browOuterUpLeft', 'browOuterLeft'],
      ['browOuterUpRight', 'browOuterRight'],
      ['browDownLeft', 'browDownLeft'],
      ['browDownRight', 'browDownRight']
    ]
    for (const [expr, key] of map) {
      const found = names.find((n) => n.toLowerCase() === expr.toLowerCase())
      if (found) this.browExpressions.push({ key, name: found })
    }
    if (this.browExpressions.length > 0) return

    const bound = new Set<string>()
    for (const expression of this.vrm.expressionManager?.expressions ?? []) {
      for (const bind of expression.binds) {
        if ('primitives' in bind && 'index' in bind) {
          for (const mesh of bind.primitives as Mesh[]) bound.add(`${mesh.uuid}/${bind.index as number}`)
        }
      }
    }
    const find = (pattern: RegExp) => {
      let chosen: string | undefined
      const targets: MorphTarget[] = []
      this.root.traverse((o) => {
        if (!(o instanceof Mesh) || !o.morphTargetDictionary) return
        chosen ??= Object.keys(o.morphTargetDictionary).find((n) => pattern.test(n))
        const index = chosen === undefined ? undefined : o.morphTargetDictionary[chosen]
        if (index !== undefined) targets.push({ mesh: o, index, shared: bound.has(`${o.uuid}/${index}`) })
      })
      return targets
    }
    this.browUp = find(BROW_UP)
    if (!this.browUp.length) this.browUp = find(BROW_WORRIED)
    this.browDown = find(BROW_DOWN)
  }

  private bone(name: string) {
    return this.vrm.humanoid.getNormalizedBoneNode(name as VRMHumanBoneName)
  }

  /** VRM0 は -Z 向きのモデルを 180 度回して表示しているので、回転軸の x/z を反転して合わせる */
  private rotateNode(node: Object3D | null, q: Quaternion, fix?: RestFix) {
    if (!node) return
    applyRestFix(node.quaternion.copy(q), fix)
    if (this.legacy) {
      node.quaternion.x *= -1
      node.quaternion.z *= -1
    }
  }

  update(dt: number, pose: Pose, expression: string, holdProp: boolean) {
    if (this.prop) {
      this.holdWeight += ((holdProp ? 1 : 0) - this.holdWeight) * (1 - Math.exp(-dt / 0.15))
      // しまうときは、腕を下ろし終えるころに消す
      this.prop.node.visible = holdProp || this.holdWeight > 0.1
    }
    this.applyBody(pose)
    this.applyArm('left', pose.leftHand)
    this.applyArm('right', pose.rightHand)
    this.applyFace(dt, pose, expression)
    this.vrm.update(dt)
    if (this.browUp.length || this.browDown.length) {
      const up = Math.max(pose.browInner, (pose.browOuterLeft + pose.browOuterRight) / 2)
      const down = (pose.browDownLeft + pose.browDownRight) / 2
      this.applyMorph(this.browUp, clamp(up - down))
      this.applyMorph(this.browDown, clamp(down - up))
    }
  }

  private applyMorph(targets: MorphTarget[], value: number) {
    for (const { mesh, index, shared } of targets) {
      const influences = mesh.morphTargetInfluences
      if (influences) influences[index] = clamp(shared ? influences[index]! + value : value)
    }
  }

  private applyBody(p: Pose) {
    if (this.hips) this.hips.position.y = this.hipsRestY + p.lift * this.liftScale

    const body = this.bodyQuat.setFromEuler(euler.set(p.bodyPitch, p.bodyYaw, p.bodyRoll, 'YXZ'))
    // 同じ軸の回転を分配するので、合成すると body に戻る
    for (const { node, ratio } of this.spineChain) {
      this.rotateNode(node, q1.slerpQuaternions(identity, body, ratio))
    }

    // 体が傾いても、頭は認識した向きになるよう差分を首と頭に分ける (首ボーンがないモデルは頭に 100% 渡す)
    q1.setFromEuler(euler.set(p.pitch, p.yaw, p.roll, 'YXZ')).premultiply(q2.copy(body).invert())
    if (this.neck) {
      q2.slerpQuaternions(identity, q1, 0.4)
      this.rotateNode(this.neck, q2)
      this.rotateNode(this.head, q1.premultiply(q2.invert()))
    } else {
      this.rotateNode(this.head, q1)
    }
  }

  private applyArm(side: Side, hand: HandPose | null) {
    const s = side === 'left' ? 1 : -1
    const nodes = this.arms[side]

    // 手を追跡していないときの腕。自然に下ろすか、持ち物を胸の前で持つ
    const hold = this.prop?.hand === side ? this.holdWeight : 0
    const restBase = REST_ARM[side]
    qRestUpper.copy(restBase.upper)
    qRestLower.copy(restBase.lower)
    qRestWrist.copy(restBase.wrist)
    if (hold > 0.001) {
      const held = HELD_ARM[side]
      qRestUpper.slerp(held.upper, hold)
      qRestLower.slerp(held.lower, hold)
      qRestWrist.slerp(held.wrist, hold)
    }

    const applyFinger = (bone: FingerBone, x: number, y: number, z: number) => {
      if (!bone.node) return
      q3.setFromEuler(euler.set(x, y, z, 'YXZ'))
      const grip = hold > 0.001 ? this.prop?.grip.get(bone.gripKey) : undefined
      this.rotateNode(bone.node, grip ? q3.slerp(grip, hold) : q3, bone.fix)
    }

    if (!hand) {
      this.twist[side] = 0
      this.rotateNode(nodes.shoulder, qShoulder.setFromEuler(euler.set(0, 0, -0.04 * s, 'YXZ')))
      this.rotateNode(nodes.upper.node, qRestUpper, nodes.upper.fix)
      this.rotateNode(nodes.lower.node, qRestLower, nodes.lower.fix)
      this.rotateNode(nodes.hand.node, qRestWrist, nodes.hand.fix)
      for (const bone of nodes.fingers) applyFinger(bone, 0, 0, -0.2 * s)
      for (const bone of nodes.thumb) applyFinger(bone, 0, 0.1 * s, 0)
      return
    }

    const { weight } = hand
    // 持ち物がある腕は、手が映っていない間は姿勢推定の手首へ引っ張らず持ち姿勢を保つ
    const armWeight = weight * (1 - hold * (1 - hand.palmWeight))
    // 奥行き誤差で腕が背中側へ回り込むのを、胴体ローカル座標系で防ぐ
    qBodyInv.copy(this.bodyQuat).invert()
    const clampInTorso = (out: Vector3, v: Vec3, minZ: number) => {
      out.set(v[0], v[1], v[2])
      if (out.lengthSq() < 1e-8) out.set(0.15 * s, -0.95, 0.15)
      out.normalize().applyQuaternion(qBodyInv)
      if (out.z < minZ) {
        out.z = minZ
        out.normalize()
      }
      return out
    }
    clampInTorso(vUpper, hand.upper, -0.25)
    clampInTorso(vLower, hand.lower, -0.2)

    // 腕を高く上げたり前に出したりしたとき、鎖骨 (Shoulder) も自然に連動させ、その回転を solveArm の親に正しく反映する
    const liftAngle = clamp((vUpper.y + 0.25) * 0.22, 0, 0.22)
    const protractAngle = clamp(vUpper.z * 0.1, -0.06, 0.12)
    const shoulderZ = (-0.04 * (1 - armWeight) + liftAngle * armWeight) * s
    const shoulderY = -protractAngle * armWeight * s
    qShoulder.setFromEuler(euler.set(0, shoulderY, shoulderZ, 'YXZ'))
    this.rotateNode(nodes.shoulder, qShoulder)

    // ワールド座標へ戻して、胸 + 鎖骨の親回転から上腕・前腕・手首を一貫して解く
    vUpper.applyQuaternion(this.bodyQuat).normalize()
    vLower.applyQuaternion(this.bodyQuat).normalize()
    if (nodes.shoulder) qArmParent.copy(this.bodyQuat).multiply(qShoulder)
    else qArmParent.copy(this.bodyQuat)

    const tracked = solveArm(side, qArmParent, vUpper, vLower, hand.palm)
    tracked.wrist.slerp(identity, 1 - hand.palmWeight)
    this.twist[side] = shareTwist(tracked, this.twist[side])
    limitWrist(tracked)
    this.rotateNode(nodes.upper.node, qRestUpper.slerp(tracked.upper, armWeight), nodes.upper.fix)
    this.rotateNode(nodes.lower.node, qRestLower.slerp(tracked.lower, armWeight), nodes.lower.fix)
    this.rotateNode(nodes.hand.node, qRestWrist.slerp(tracked.wrist, armWeight), nodes.hand.fix)

    for (let i = 0; i < 12; i++) {
      applyFinger(nodes.fingers[i]!, 0, 0, -s * (0.2 + (hand.curls[i]! - 0.2) * weight * hand.palmWeight))
    }
    const thumb = hand.thumb * 0.6 * weight * hand.palmWeight
    applyFinger(nodes.thumb[0]!, 0, thumb * 0.4 * s, 0)
    applyFinger(nodes.thumb[1]!, 0, (0.1 + thumb) * s, 0)
    applyFinger(nodes.thumb[2]!, 0, (0.1 + thumb) * s, 0)
  }

  private applyFace(dt: number, p: Pose, expression: string) {
    const manager = this.vrm.expressionManager
    if (!manager) return

    const active = expression === 'surprised' ? (this.surprised ?? '') : expression
    if (active && !this.weights.has(active) && manager.getExpression(active)) this.weights.set(active, 0)
    let strongest = 0
    for (const [name, weight] of this.weights) {
      const next = weight + ((name === active ? 1 : 0) - weight) * (1 - Math.exp(-dt / 0.07))
      manager.setValue(name, next < 0.005 ? 0 : next)
      if (next < 0.005 && name !== active) this.weights.delete(name)
      else this.weights.set(name, next)
      strongest = Math.max(strongest, next)
    }

    // VRM1 は表情側でまばたき・口の抑制を指定できる。VRM0 にはないため、破綻しないよう弱める
    const eyes = this.legacy ? 1 - strongest : 1
    const mouth = this.legacy ? 1 - strongest * 0.4 : 1
    if (this.hasSplitBlink) {
      manager.setValue('blinkLeft', p.blinkLeft * eyes)
      manager.setValue('blinkRight', p.blinkRight * eyes)
    } else {
      manager.setValue('blink', ((p.blinkLeft + p.blinkRight) / 2) * eyes)
    }
    for (const vowel of VOWELS) manager.setValue(vowel, p.vowels[vowel] * mouth)

    for (const { key, name } of this.browExpressions) manager.setValue(name, p[key])

    if (this.vrm.lookAt) {
      this.vrm.lookAt.yaw = (p.gazeYaw * 180) / Math.PI
      this.vrm.lookAt.pitch = (p.gazePitch * 180) / Math.PI
    }
  }

  dispose() {
    this.root.removeFromParent()
    VRMUtils.deepDispose(this.root)
  }
}
