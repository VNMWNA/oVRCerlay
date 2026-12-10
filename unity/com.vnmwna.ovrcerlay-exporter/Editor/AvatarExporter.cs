#if OVR_SDK && OVR_NDMF && OVR_LILTOON && OVR_VRM
using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Linq;
using System.Reflection;
using System.Text;
using System.Text.RegularExpressions;
using com.github.hkrn;
using nadena.dev.ndmf;
using nadena.dev.ndmf.platform;
using Newtonsoft.Json;
using Newtonsoft.Json.Linq;
using UnityEditor;
using UnityEngine;
using UnityEngine.Animations;
using UnityEngine.Rendering;
using VRC.Dynamics;
using VRC.SDK3.Avatars.Components;
using VRC.SDK3.Dynamics.PhysBone.Components;
using Object = UnityEngine.Object;

namespace OVRCerlay
{
    /// <summary>アバターの複製を oVRCerlay 向けに整えて VRM にする。元のアバターとアセットには書き込まない</summary>
    internal sealed class AvatarExporter
    {
        private const BindingFlags Any = BindingFlags.Static | BindingFlags.Instance | BindingFlags.Public | BindingFlags.NonPublic;
        private const string BlinkShape = "ov_blink", BlinkLeftShape = "ov_blink_L", BlinkRightShape = "ov_blink_R";
        /// <summary>oVRCerlay が眉の動きに使う名前</summary>
        private const string BrowUpShape = "brow_up", BrowDownShape = "brow_down";
        private static readonly string[] BrowSync = { "browInnerUp", "browOuterUpLeft", "browOuterUpRight", "browDownLeft", "browDownRight" };
        private const string Hidden = "ov_hidden";

        public readonly List<string> Notes = new();
        private readonly FaceInfo _face;
        private readonly List<FaceExpression> _expressions;
        private readonly bool _bakeCloth;
        private readonly HashSet<Renderer> _hidden;
        private readonly List<Object> _temporary = new();
        private GameObject _root;
        private Animator _animator;

        /// <param name="hidden">写さないもの (元のアバターの Renderer)</param>
        public AvatarExporter(FaceInfo face, bool bakeCloth, IEnumerable<Renderer> hidden)
        {
            _hidden = hidden.ToHashSet();
            _face = face;
            _expressions = face.Expressions.Where(e => e.Slot != Slot.None).ToList();
            _bakeCloth = bakeCloth;
        }

        private static string ShapeOf(FaceExpression e) => "ov_" + e.Name;

        public void Export(VRCAvatarDescriptor source, string file, Action<string, float> progress)
        {
            var work = Path.Combine(Path.GetTempPath(), "oVRCerlay-" + Guid.NewGuid().ToString("N"));
            Directory.CreateDirectory(work);
            Directory.CreateDirectory(Path.GetDirectoryName(file)!);
            _root = Object.Instantiate(source.gameObject);
            try
            {
                _root.name = Path.GetFileNameWithoutExtension(file);
                _root.SetActive(true);
                _root.transform.SetPositionAndRotation(Vector3.zero, Quaternion.identity);
                _animator = _root.GetComponent<Animator>();
                if (!_animator || !_animator.isHuman) throw new InvalidOperationException("Humanoid のアバターではありません。");

                progress("アバターを準備しています", 0.1f);
                var originals = source.GetComponentsInChildren<Renderer>(true);
                var copies = _root.GetComponentsInChildren<Renderer>(true);
                for (var i = 0; i < originals.Length; i++) if (_hidden.Contains(originals[i])) Object.DestroyImmediate(copies[i]);
                RemoveBuildTools();
                var component = AddVrmComponent();

                // NDMF VRM Exporter は書き出し処理を公開していないので、名前で呼び出す
                var types = typeof(NdmfVrmExporterComponent).Assembly.GetTypes();
                var platformType = types.First(t => t.Name == "NdmfVrmExporterPlatform");
                var platform = (INDMFPlatformProvider)platformType.GetField("Instance", Any)!.GetValue(null);
                var skip = platformType.GetProperty("SkipExportingVrmFile", Any)!;
                var export = types.First(t => t.Name == "NdmfVrmExporterPlugin").GetMethod("ExportVrmFile", Any)!;
                using (new AmbientPlatform.Scope(platform))
                using (new OverrideTemporaryDirectoryScope(null))
                {
                    progress("衣装とギミックを組み立てています", 0.2f);
                    // 先に NDMF の処理だけを済ませ、整えてから自分で書き出す
                    BuildContext context;
                    skip.SetValue(platform, true);
                    // NDMF は報告が1件でもあると NDMF Console を前に出すので、中身を見てから出す
                    var quiet = nadena.dev.ndmf.ui.ErrorReportWindow.DISABLE_WINDOW;
                    nadena.dev.ndmf.ui.ErrorReportWindow.DISABLE_WINDOW = true;
                    try { context = AvatarProcessor.ProcessAvatar(_root, platform); }
                    finally
                    {
                        skip.SetValue(platform, false);
                        nadena.dev.ndmf.ui.ErrorReportWindow.DISABLE_WINDOW = quiet;
                    }
                    ShowReport(context.ErrorReport);

                    progress("質感と表情を変換しています", 0.5f);
                    ConvertMaterials();
                    RepairSkins();
                    RemoveGimmicks();
                    FollowBody();
                    SettleHair();
                    BakeOutlineWidth();
                    if (_bakeCloth) BakeCloth();
                    BakeShapes();

                    progress("VRMを書き出しています", 0.7f);
                    var draft = Path.Combine(work, "avatar");
                    SetAuthor(component);
                    try { export.Invoke(null, new object[] { component, context, draft, Path.Combine(work, "work") }); }
                    catch (TargetInvocationException e) when (e.InnerException != null) { throw new InvalidOperationException(e.InnerException.Message, e.InnerException); }
                    // 途中で失敗しても、前に書き出したファイルを壊さない
                    var result = RewriteJson(File.ReadAllBytes(draft + ".vrm"), Path.GetFileNameWithoutExtension(file));
                    File.WriteAllBytes(draft + ".vrm", result);
                    File.Copy(draft + ".vrm", file, true);
                }
            }
            finally
            {
                Object.DestroyImmediate(_root);
                foreach (var o in _temporary.Where(o => o)) Object.DestroyImmediate(o);
                // 一時フォルダが消せなくても、書き出し自体は成功している
                try { Directory.Delete(work, true); } catch (Exception e) when (e is IOException or UnauthorizedAccessException) { }
            }
        }

        /// <summary>AAO は VRChat 以外へ書き出すと、最適化の設定について必ず警告する。VRM では最適化を外しているので、それだけなら出さない</summary>
        private static void ShowReport(ErrorReport report)
        {
            // 一覧は System.Collections.Immutable の型で、この asmdef からは参照できないので名前で読む
            var errors = ((System.Collections.IEnumerable)typeof(ErrorReport).GetProperty("Errors")!.GetValue(report)).Cast<ErrorContext>();
            if (errors.Any(e => !(e.TheError is SimpleError s && s.TitleKey.StartsWith("NonVRChatPlatformSupport:", StringComparison.Ordinal)))) nadena.dev.ndmf.ui.ErrorReportWindow.ShowReport(report);
        }

        private T Temp<T>(T o) where T : Object { _temporary.Add(o); return o; }

        private Transform Bone(HumanBodyBones bone) => _animator.GetBoneTransform(bone);

        // ---- 準備 -------------------------------------------------------------

        /// <summary>容量削減や Quest 変換は VRM には要らず、使うモーフまで消すことがある</summary>
        private void RemoveBuildTools()
        {
            foreach (var m in _root.GetComponentsInChildren<MonoBehaviour>(true))
            {
                if (!m) continue;
                var type = m.GetType().FullName ?? "";
                if (type.StartsWith("KRT.VRCQuestTools") || type.EndsWith(".TraceAndOptimize")) Object.DestroyImmediate(m);
            }
            foreach (var old in _root.GetComponentsInChildren<NdmfVrmExporterComponent>(true)) Object.DestroyImmediate(old);
        }

        private NdmfVrmExporterComponent AddVrmComponent()
        {
            var component = _root.AddComponent<NdmfVrmExporterComponent>();
            var so = new SerializedObject(component);
            SerializedProperty Find(string name) => so.FindProperty(name) ?? throw new InvalidOperationException("この版の NDMF VRM Exporter には対応していません (" + name + ")。");
            Find("authors").arraySize = 0;
            Find("version").stringValue = "1.0";
            Find("thirdPartyLicenses").stringValue = "Personal use only. Not for redistribution. The terms of each original product apply.";
            Find("enableContactInformationOnVRChatAutofill").boolValue = false;
            Find("enableKhrMaterialsVariants").boolValue = false;

            foreach (var slot in new[] { Slot.Happy, Slot.Angry, Slot.Sad, Slot.Relaxed, Slot.Surprised })
            {
                var e = _expressions.FirstOrDefault(x => x.Slot == slot);
                SetExpression(Find($"expressionPreset{slot}BlendShape"), null, e == null ? "" : ShapeOf(e), true);
            }
            SetExpression(Find("expressionPresetBlinkLeftBlendShape"), null, _face.BlinkLeft.Length > 0 ? BlinkLeftShape : "", false);
            SetExpression(Find("expressionPresetBlinkRightBlendShape"), null, _face.BlinkRight.Length > 0 ? BlinkRightShape : "", false);

            var customs = _expressions.Where(x => x.Slot == Slot.Other).Select(x => (name: x.Name, shape: ShapeOf(x), block: true))
                .Concat(BrowSync.Where(_face.Names.Contains).Select(x => (name: x, shape: x, block: false))).ToArray();
            var list = Find("expressionCustomBlendShapes");
            list.arraySize = customs.Length;
            for (var i = 0; i < customs.Length; i++) SetExpression(list.GetArrayElementAtIndex(i), customs[i].name, customs[i].shape, customs[i].block);
            so.ApplyModifiedPropertiesWithoutUndo();
            return component;
        }

        /// <remarks>組み立て中の検査は、作者名が空なら何も出さずに終わる。先に入れると、あとで直すメッシュにも警告ウィンドウが出る</remarks>
        private static void SetAuthor(NdmfVrmExporterComponent component)
        {
            var so = new SerializedObject(component);
            var authors = so.FindProperty("authors");
            authors.arraySize = 1;
            authors.GetArrayElementAtIndex(0).stringValue = "Original avatar author";
            so.ApplyModifiedPropertiesWithoutUndo();
        }

        private static void SetExpression(SerializedProperty p, string name, string shape, bool blockBlink)
        {
            if (name != null)
            {
                p.FindPropertyRelative("expressionName").stringValue = name;
                p.FindPropertyRelative("isPreset").boolValue = false;
            }
            p.FindPropertyRelative("baseType").intValue = 0;
            p.FindPropertyRelative("blendShapeName").stringValue = shape;
            foreach (var field in new[] { "overrideBlink", "overrideMouth" })
            {
                var e = p.FindPropertyRelative(field);
                e.enumValueIndex = Array.IndexOf(e.enumNames, blockBlink && field == "overrideBlink" ? "Block" : "None");
            }
        }

        /// <summary>見えるものを何も動かさない揺れものと追従は、触られ判定などの仕掛けなので外す</summary>
        /// <remarks>追従先がないまま書き出されると、VRM 全体が読み込めなくなる</remarks>
        private void RemoveGimmicks()
        {
            var visible = new HashSet<Transform>();
            void Add(Transform t) { for (; t && visible.Add(t); t = t.parent) { } }
            foreach (var r in _root.GetComponentsInChildren<Renderer>())
            {
                var mesh = MeshOf(r);
                if (!mesh) continue;
                Add(r.transform);
                if (r is not SkinnedMeshRenderer s) continue;
                var bones = s.bones;
                foreach (var i in mesh.GetAllBoneWeights().Where(w => w.weight > 0).Select(w => w.boneIndex).Distinct()) if (i < bones.Length) Add(bones[i]);
            }
            foreach (var bone in _root.GetComponentsInChildren<VRCPhysBone>(true)) if (!visible.Contains(bone.GetRootTransform())) Object.DestroyImmediate(bone);
            bool Valid(Transform target, Transform from) => from && from.IsChildOf(_root.transform) && from.gameObject.activeInHierarchy && visible.Contains(target);
            foreach (var c in _root.GetComponentsInChildren<VRCConstraintBase>(true))
            {
                var target = c.TargetTransform ? c.TargetTransform : c.transform;
                if (c.Sources.Count == 0 || !Valid(target, c.Sources[0].SourceTransform)) Object.DestroyImmediate(c);
            }
            foreach (var c in _root.GetComponentsInChildren<IConstraint>(true))
                if (c.sourceCount == 0 || !Valid(((Component)c).transform, c.GetSource(0).sourceTransform)) Object.DestroyImmediate((Component)c);
        }

        // ---- 質感 -------------------------------------------------------------

        internal static Mesh MeshOf(Renderer r) => r is SkinnedMeshRenderer s ? s.sharedMesh : r is MeshRenderer && r.TryGetComponent<MeshFilter>(out var f) ? f.sharedMesh : null;

        /// <summary>MToon に変換できない質感だけ、近い lilToon に置き換える</summary>
        private void ConvertMaterials()
        {
            var cache = new Dictionary<Material, Material>();
            foreach (var r in _root.GetComponentsInChildren<Renderer>())
            {
                var mesh = MeshOf(r);
                if (!mesh) continue;
                // メッシュの分割数より多いマテリアルは重ね塗り用で、VRM では表せない
                var mats = r.sharedMaterials.Take(mesh.subMeshCount).ToArray();
                for (var i = 0; i < mats.Length; i++)
                {
                    if (!mats[i]) continue;
                    if (!cache.TryGetValue(mats[i], out var converted)) cache[mats[i]] = converted = Convert(mats[i]);
                    mats[i] = converted;
                }
                r.sharedMaterials = mats;
                if (mats.All(m => !m || m.name == Hidden)) r.gameObject.SetActive(false);
            }
        }

        private Material Convert(Material m)
        {
            var shader = m.shader.name;
            var lil = shader == "lilToon" || shader.StartsWith("Hidden/lilToon") || shader.StartsWith("_lil/");
            Material Simple(string target, Color color)
            {
                var simple = Temp(new Material(Shader.Find(target)) { name = m.name });
                simple.SetColor("_Color", color);
                return simple;
            }
            if (Regex.IsMatch(shader, "shadow$|darkness|screen|distort|stencil|depth", RegexOptions.IgnoreCase))
            {
                var hidden = Simple("Hidden/lilToonTransparent", new Color(1, 1, 1, 0));
                hidden.name = Hidden;
                return hidden;
            }
            if (Regex.IsMatch(shader, "Gem|Refraction|Glass", RegexOptions.IgnoreCase))
            {
                var tint = lil ? m.GetColor("_Color") : Color.white;
                tint.a = shader.Contains("Gem") ? 0.45f : 0.08f;
                var glass = Simple("Hidden/lilToonTransparent", tint);
                if (lil) glass.SetTexture("_MainTex", m.GetTexture("_MainTex"));
                Notes.Add($"「{m.name}」は特殊な透明素材なので、普通の半透明に置き換えました。");
                return glass;
            }
            if (lil)
            {
                if (!shader.Contains("Fur")) return m;
                Notes.Add($"「{m.name}」の毛並みは VRM で表せないので、平らな表面にしました。");
                return Temp(new Material(m) { name = m.name, shader = Shader.Find("lilToon"), renderQueue = -1 });
            }
            var tag = m.GetTag("RenderType", false, "");
            var kind = tag.Contains("Cutout") || m.renderQueue is >= 2450 and < 2500 ? "Hidden/lilToonCutout"
                : tag == "Transparent" || m.renderQueue >= 3000 ? "Hidden/lilToonTransparent" : "lilToon";
            var plain = Simple(kind, m.HasProperty("_Color") ? m.GetColor("_Color") : Color.white);
            if (m.HasProperty("_MainTex")) plain.SetTexture("_MainTex", m.GetTexture("_MainTex"));
            Notes.Add($"「{m.name}」({shader}) は、色と模様だけを引き継ぎました。");
            return plain;
        }

        // ---- 動き -------------------------------------------------------------

        /// <summary>ボーンの欠けたメッシュを、Unity での見た目に合わせて補う</summary>
        /// <remarks>NDMF VRM Exporter は、そういうメッシュが1つでもあると全体を書き出さない</remarks>
        private void RepairSkins()
        {
            var hips = Bone(HumanBodyBones.Hips);
            foreach (var smr in _root.GetComponentsInChildren<SkinnedMeshRenderer>())
            {
                var src = smr.sharedMesh;
                if (!src) continue;
                var bones = smr.bones;
                var binds = src.bindposes;
                var weights = src.boneWeights;
                var rigid = weights.Length == 0;
                if (rigid)
                {
                    // 重みがなければ、rootBone (なければ自分) の位置にそのまま描かれる
                    var drawn = smr.rootBone ? smr.rootBone : smr.transform;
                    var anchor = drawn.IsChildOf(hips) ? drawn : smr.transform;
                    bones = new[] { anchor };
                    binds = new[] { anchor.worldToLocalMatrix * drawn.localToWorldMatrix };
                    weights = Enumerable.Repeat(new BoneWeight { weight0 = 1 }, src.vertexCount).ToArray();
                }
                var used = weights.SelectMany(w => new[] { (i: w.boneIndex0, w: w.weight0), (i: w.boneIndex1, w: w.weight1), (i: w.boneIndex2, w: w.weight2), (i: w.boneIndex3, w: w.weight3) })
                    .Where(x => x.w > 0).Select(x => x.i).Distinct().ToArray();
                var valid = Enumerable.Range(0, Mathf.Min(bones.Length, binds.Length)).Where(i => bones[i] && bones[i].IsChildOf(_root.transform)).ToArray();
                // ボーンは多い分には構わないが、足りないと Unity も描かない
                if (bones.Length < binds.Length || valid.Length == 0 || used.Any(i => i >= binds.Length))
                {
                    Notes.Add($"「{smr.name}」は付いているボーンがなく、Unity でも表示されないので外しました。");
                    smr.sharedMesh = null;
                    continue;
                }
                var missing = used.Except(valid).ToArray();
                if (!rigid && missing.Length == 0 && used.All(i => bones[i].gameObject.activeInHierarchy)) continue;

                Vector3 Rest(int i) => binds[i].inverse.GetColumn(3);
                foreach (var (i, near) in missing.Select(i => (i, valid.OrderBy(v => (Rest(v) - Rest(i)).sqrMagnitude).First())).ToArray()) (bones[i], binds[i]) = (bones[near], binds[near]);
                // 非表示のボーンは書き出されないので、表示されている親に付け替える
                foreach (var i in used.Where(i => !bones[i].gameObject.activeInHierarchy))
                {
                    var parent = bones[i];
                    while (!parent.gameObject.activeInHierarchy) parent = parent.parent;
                    binds[i] = parent.worldToLocalMatrix * bones[i].localToWorldMatrix * binds[i];
                    bones[i] = parent;
                }
                if (missing.Length > 0) Notes.Add($"「{smr.name}」はボーンが {missing.Length} 本なくなっていたので、近くのボーンで代用しました。");
                var mesh = Temp(Object.Instantiate(src));
                mesh.name = src.name;
                if (rigid) mesh.boneWeights = weights;
                mesh.bindposes = binds;
                smr.sharedMesh = mesh;
                smr.bones = bones;
            }
        }

        private static readonly HumanBodyBones[] Anchors =
        {
            HumanBodyBones.Hips, HumanBodyBones.Spine, HumanBodyBones.Chest, HumanBodyBones.Head,
            HumanBodyBones.LeftUpperArm, HumanBodyBones.LeftLowerArm, HumanBodyBones.LeftHand,
            HumanBodyBones.RightUpperArm, HumanBodyBones.RightLowerArm, HumanBodyBones.RightHand,
            HumanBodyBones.LeftUpperLeg, HumanBodyBones.LeftLowerLeg, HumanBodyBones.LeftFoot,
            HumanBodyBones.RightUpperLeg, HumanBodyBones.RightLowerLeg, HumanBodyBones.RightFoot
        };

        /// <summary>体に付いていない小物が置き去りにならないよう、近いボーンに付ける</summary>
        private void FollowBody()
        {
            var hips = Bone(HumanBodyBones.Hips);
            var head = Bone(HumanBodyBones.Head);
            foreach (var r in _root.GetComponentsInChildren<Renderer>())
            {
                if (!MeshOf(r) || r.transform.IsChildOf(hips)) continue;
                if (r is SkinnedMeshRenderer s && s.bones.Any(b => b && b != s.transform)) continue;
                var target = ConstraintSource(r.transform, hips);
                if (!target)
                {
                    var center = r.bounds.center;
                    target = center.y > head.position.y ? head : Anchors.Select(Bone).Where(b => b).OrderBy(b => (b.position - center).sqrMagnitude).First();
                    Notes.Add($"「{r.name}」は体に付いていなかったので、{target.name} に付けました。");
                }
                r.transform.SetParent(target, true);
            }
        }

        private Transform ConstraintSource(Transform t, Transform hips)
        {
            for (; t && t != _root.transform; t = t.parent)
            {
                var sources = new List<Transform>();
                if (t.TryGetComponent<VRCConstraintBase>(out var v)) for (var i = 0; i < v.Sources.Count; i++) sources.Add(v.Sources[i].SourceTransform);
                if (t.TryGetComponent<IConstraint>(out var c)) for (var i = 0; i < c.sourceCount; i++) sources.Add(c.GetSource(i).sourceTransform);
                var found = sources.FirstOrDefault(s => s && s.IsChildOf(hips));
                if (found) return found;
            }
            return null;
        }

        /// <summary>VRM には揺れる角度の制限がなく、制限前提の強い重力だと髪が首を突き抜ける</summary>
        private void SettleHair()
        {
            var head = Bone(HumanBodyBones.Head);
            var neck = Bone(HumanBodyBones.Neck);
            VRCPhysBoneCollider collider = null;
            if (neck)
            {
                var length = Vector3.Distance(neck.position, head.position);
                var shoulders = Vector3.Distance(Bone(HumanBodyBones.LeftUpperArm).position, Bone(HumanBodyBones.RightUpperArm).position);
                var scale = Mathf.Max(neck.lossyScale.y, 1e-4f);
                collider = neck.gameObject.AddComponent<VRCPhysBoneCollider>();
                collider.shapeType = VRCPhysBoneColliderBase.ShapeType.Capsule;
                collider.radius = shoulders * 0.17f / scale;
                collider.height = length * 2.5f / scale;
                collider.position = neck.InverseTransformPoint(Vector3.Lerp(neck.position, head.position, 0.4f));
                collider.rotation = Quaternion.FromToRotation(Vector3.up, neck.InverseTransformDirection(head.position - neck.position));
            }
            foreach (var bone in _root.GetComponentsInChildren<VRCPhysBone>())
            {
                // 掴めるだけで揺れない眼鏡や帽子は、VRM では遅れて付いてくるので固定する
                if (bone.pull >= 0.99f && bone.spring <= 0.01f)
                {
                    Object.DestroyImmediate(bone);
                    continue;
                }
                var hangs = bone.limitType != VRCPhysBoneBase.LimitType.None && bone.gravity > 0;
                if (hangs)
                {
                    bone.gravity = 0;
                    bone.gravityCurve = null;
                }
                var root = bone.GetRootTransform();
                // 垂れて首の高さまで届く髪だけに当たり判定を付ける
                if (collider && hangs && root.IsChildOf(head) && root.GetComponentsInChildren<Transform>().Any(t => t.position.y < head.position.y)) bone.colliders.Add(collider);
                // NDMF VRM Exporter は、当たり判定を1つでも共有する揺れもの同士の判定をすべて混ぜてしまう。
                // 尻尾が自分にぶつかって暴れたり、スカートが押し上げられたりするので、共有をなくす
                bone.colliders = bone.colliders.Where(c => c).Distinct().Select(c =>
                {
                    var own = (VRCPhysBoneColliderBase)c.gameObject.AddComponent(c.GetType());
                    EditorUtility.CopySerialized(c, own);
                    return own;
                }).ToList();
            }
        }

        // ---- 表情と体型 ---------------------------------------------------------

        /// <summary>今の顔・体型を頂点に焼き込み、使うモーフだけを残す</summary>
        private void BakeShapes()
        {
            var descriptor = _root.GetComponent<VRCAvatarDescriptor>();
            var all = _root.GetComponentsInChildren<SkinnedMeshRenderer>();
            var face = !_face.Mesh ? null : descriptor.VisemeSkinnedMesh ? descriptor.VisemeSkinnedMesh : all.FirstOrDefault(s => s.name == _face.Mesh.name);
            foreach (var smr in all)
            {
                var src = smr.sharedMesh;
                if (!src || src.blendShapeCount == 0) continue;
                var names = Enumerable.Range(0, src.blendShapeCount).Select(src.GetBlendShapeName).ToArray();
                var index = new Dictionary<string, int>();
                for (var i = 0; i < names.Length; i++) index[names[i]] = i;
                var weights = names.Select((_, i) => smr.GetBlendShapeWeight(i)).ToArray();
                if (smr == face) foreach (var (name, value) in _face.Idle) if (index.TryGetValue(name, out var i)) weights[i] = value;

                var count = src.vertexCount;
                var dv = new Vector3[count];
                var dn = new Vector3[count];
                var dt = new Vector3[count];
                (Vector3[] v, Vector3[] n) Sum(IEnumerable<(int shape, float weight)> parts)
                {
                    var v = new Vector3[count];
                    var n = new Vector3[count];
                    foreach (var (shape, weight) in parts)
                    {
                        if (Mathf.Abs(weight) < 0.01f) continue;
                        var frame = src.GetBlendShapeFrameCount(shape) - 1;
                        src.GetBlendShapeFrameVertices(shape, frame, dv, dn, dt);
                        var k = weight / src.GetBlendShapeFrameWeight(shape, frame);
                        for (var j = 0; j < count; j++) { v[j] += dv[j] * k; n[j] += dn[j] * k; }
                    }
                    return (v, n);
                }

                var keep = new List<(string name, Vector3[] v, Vector3[] n)>();
                void Keep(string name, IEnumerable<(string shape, float weight)> parts)
                {
                    if (keep.Any(k => k.name == name)) return;
                    var (v, n) = Sum(parts.Where(p => index.ContainsKey(p.shape)).Select(p => (index[p.shape], p.weight)).ToArray());
                    keep.Add((name, v, n));
                }
                // 焼き込んだ分を差し引き、ちょうど 100 になるようにする
                IEnumerable<(string, float)> Full(params string[] shapes) => shapes.Where(index.ContainsKey).Select(s => (s, 100f - weights[index[s]]));

                if (smr == face)
                {
                    var blink = _face.Blink.Any(index.ContainsKey);
                    // まばたきは番号で指定するので、必ず先頭に置く
                    if (blink) Keep(BlinkShape, Full(_face.Blink));
                    foreach (var name in (descriptor.VisemeBlendShapes ?? Array.Empty<string>()).Where(n => !string.IsNullOrEmpty(n) && index.ContainsKey(n))) Keep(name, new[] { (name, 100f) });
                    if (_face.BlinkLeft.Length > 0) Keep(BlinkLeftShape, Full(_face.BlinkLeft));
                    if (_face.BlinkRight.Length > 0) Keep(BlinkRightShape, Full(_face.BlinkRight));
                    foreach (var name in BrowSync.Where(index.ContainsKey)) Keep(name, new[] { (name, 100f) });
                    if (_face.BrowUp != null) Keep(BrowUpShape, Full(_face.BrowUp));
                    if (_face.BrowDown != null) Keep(BrowDownShape, Full(_face.BrowDown));
                    foreach (var e in _expressions) Keep(ShapeOf(e), e.Weights.Where(w => index.ContainsKey(w.Key)).Select(w => (w.Key, w.Value - weights[index[w.Key]])));

                    var eyes = descriptor.customEyeLookSettings;
                    eyes.eyelidType = blink ? VRCAvatarDescriptor.EyelidType.Blendshapes : VRCAvatarDescriptor.EyelidType.None;
                    eyes.eyelidsSkinnedMesh = blink ? smr : null;
                    eyes.eyelidsBlendshapes = new[] { blink ? 0 : -1, -1, -1 };
                    if (blink) descriptor.enableEyeLook = true;
                    descriptor.customEyeLookSettings = eyes;
                }

                var (bv, bn) = Sum(weights.Select((w, i) => (i, w)));
                var mesh = Temp(Object.Instantiate(src));
                mesh.name = src.name;
                mesh.vertices = src.vertices.Select((p, j) => p + bv[j]).ToArray();
                var normals = src.normals;
                if (normals.Length == count) mesh.normals = normals.Select((p, j) => (p + bn[j]).normalized).ToArray();
                mesh.ClearBlendShapes();
                foreach (var (name, v, n) in keep) mesh.AddBlendShapeFrame(name, 100, v, n, null);
                smr.sharedMesh = mesh;
                for (var i = 0; i < mesh.blendShapeCount; i++) smr.SetBlendShapeWeight(i, 0);
            }
        }

        // ---- テクスチャへの焼き込み -------------------------------------------------

        private enum BakePass { Shade, Dilate, ComposeShade, OutlineWidth, ComposeWidth }

        /// <summary>lilToon は輪郭線の太さを頂点の色でも決められる。VRM にはないので、太さのマスク画像にする</summary>
        private void BakeOutlineWidth()
        {
            var thin = _root.GetComponentsInChildren<SkinnedMeshRenderer>().Where(s => s.sharedMesh).SelectMany(s => s.sharedMaterials.Where((m, i) =>
            {
                var channel = m && HasOutline(m) && m.HasProperty("_OutlineVertexR2Width") ? (int)m.GetFloat("_OutlineVertexR2Width") : 0;
                var colors = channel > 0 ? s.sharedMesh.colors : Array.Empty<Color>();
                return colors.Length > 0 && s.sharedMesh.GetIndices(i).Any(v => (channel == 2 ? colors[v].a : colors[v].r) < 0.95f);
            })).ToHashSet();
            BakeTextures("_OutlineWidthMask", true, BakePass.OutlineWidth, BakePass.ComposeWidth, thin.Contains, (bake, m) => bake.SetFloat("_Channel", m.GetFloat("_OutlineVertexR2Width")));
        }

        private static bool HasOutline(Material m) => m.shader.name.Contains("lilToon") && m.shader.name.Contains("Outline");

        /// <summary>書き出した VRM の JSON に手を入れる</summary>
        private byte[] RewriteJson(byte[] glb, string name)
        {
            // GLB: ヘッダー 12 バイト、JSON の長さと種類 8 バイト、JSON、残り
            var length = BitConverter.ToInt32(glb, 12);
            var json = JObject.Parse(Encoding.UTF8.GetString(glb, 20, length));
            WriteOutlineBias(json);
            RepairNames(json, name);
            var text = Encoding.UTF8.GetBytes(json.ToString(Formatting.None));
            var padded = Enumerable.Repeat((byte)' ', (text.Length + 3) / 4 * 4).ToArray();
            text.CopyTo(padded, 0);
            var rest = glb.Length - 20 - length;
            var result = new byte[20 + padded.Length + rest];
            Array.Copy(glb, result, 20);
            BitConverter.GetBytes(result.Length).CopyTo(result, 8);
            BitConverter.GetBytes(padded.Length).CopyTo(result, 12);
            padded.CopyTo(result, 20);
            Array.Copy(glb, 20 + length, result, 20 + padded.Length, rest);
            return result;
        }

        /// <summary>lilToon の「輪郭線を奥へずらす」設定は VRM にないので、oVRCerlay が読める形で書き添える</summary>
        /// <remarks>これがないと、口の中の輪郭線が顔を突き抜けて見えることがある</remarks>
        private void WriteOutlineBias(JObject json)
        {
            var bias = _root.GetComponentsInChildren<Renderer>().SelectMany(r => r.sharedMaterials).Where(m => m && HasOutline(m) && m.GetFloat("_OutlineZBias") > 0)
                .GroupBy(m => m.name).ToDictionary(g => g.Key, g => g.Max(m => m.GetFloat("_OutlineZBias")));
            foreach (var m in json["materials"]!.OfType<JObject>())
            {
                if (!bias.TryGetValue((string)m["name"] ?? "", out var value)) continue;
                var extras = m["extras"] as JObject ?? new JObject();
                extras["ovrcerlayOutlineBias"] = value;
                m["extras"] = extras;
            }
        }

        /// <summary>NDMF VRM Exporter は JSON を ASCII で書くので、日本語などの名前が崩れて届く</summary>
        /// <remarks>アバターの名前はその文字が「?」になり、独自の表情の名前は「\u3009」のような文字列のまま残る</remarks>
        private static void RepairNames(JObject json, string name)
        {
            if (json.SelectToken("extensions.VRMC_vrm.meta") is JObject meta) meta["name"] = name;
            if (json.SelectToken("extensions.VRMC_vrm.expressions.custom") is not JObject custom) return;
            foreach (var p in custom.Properties().ToArray())
            {
                var text = Regex.Replace(p.Name, @"\\u([0-9a-fA-F]{4})", m => ((char)int.Parse(m.Groups[1].Value, NumberStyles.HexNumber)).ToString());
                if (text != p.Name) p.Replace(new JProperty(text, p.Value));
            }
        }

        /// <summary>服のシワは凹凸データにしか入っておらず MToon ではほぼ見えないので、色テクスチャに陰影を焼き込む</summary>
        private void BakeCloth()
        {
            var face = _root.GetComponentsInChildren<SkinnedMeshRenderer>().Where(s => _face.Mesh && s.name == _face.Mesh.name).SelectMany(s => s.sharedMaterials).ToHashSet();
            BakeTextures("_MainTex", false, BakePass.Shade, BakePass.ComposeShade, m => IsCloth(m) && !face.Contains(m), (bake, m) =>
            {
                bake.SetTexture("_Bump", m.GetTexture("_BumpMap"));
                bake.SetFloat("_BumpScale", m.GetFloat("_BumpScale"));
                bake.SetFloat("_Strength", 0.7f);
            });
        }

        /// <summary>同じマテリアルを使うメッシュを UV 上にまとめて描き、元のテクスチャと合成して差し替える</summary>
        private void BakeTextures(string property, bool linear, BakePass draw, BakePass compose, Func<Material, bool> match, Action<Material, Material> setup)
        {
            var bake = Temp(new Material(Shader.Find("Hidden/OVRCerlay/Bake")));
            var space = linear ? RenderTextureReadWrite.Linear : RenderTextureReadWrite.sRGB;
            var groups = _root.GetComponentsInChildren<SkinnedMeshRenderer>().Where(s => s.sharedMesh)
                .SelectMany(s => s.sharedMaterials.Select((m, i) => (smr: s, material: m, submesh: i))).Where(u => match(u.material)).GroupBy(u => u.material).ToArray();
            foreach (var group in groups)
            {
                var source = group.Key;
                var main = source.GetTexture(property) ? source.GetTexture(property) : Texture2D.whiteTexture;
                var size = Mathf.Clamp(Mathf.Max(main.width, main.height), 1024, 2048);
                RenderTexture New(RenderTextureFormat format, RenderTextureReadWrite colors)
                {
                    var t = Temp(new RenderTexture(size, size, 0, format, colors));
                    t.Create();
                    return t;
                }
                var drawn = New(RenderTextureFormat.ARGBFloat, RenderTextureReadWrite.Linear);
                var next = New(RenderTextureFormat.ARGBFloat, RenderTextureReadWrite.Linear);
                setup(bake, source);
                using (var cmd = new CommandBuffer())
                {
                    cmd.SetRenderTarget(drawn);
                    cmd.ClearRenderTarget(false, true, Color.clear);
                    foreach (var (smr, _, submesh) in group)
                    {
                        var posed = Temp(new Mesh());
                        smr.BakeMesh(posed, true);
                        cmd.DrawMesh(posed, Matrix4x4.identity, bake, submesh, (int)draw);
                    }
                    Graphics.ExecuteCommandBuffer(cmd);
                }
                // 継ぎ目が出ないよう、UV の外側へ少し塗り広げる
                for (var i = 0; i < 12; i++)
                {
                    Graphics.Blit(drawn, next, bake, (int)BakePass.Dilate);
                    (drawn, next) = (next, drawn);
                }
                bake.SetTexture("_Drawn", drawn);
                var result = New(RenderTextureFormat.ARGB32, space);
                Graphics.Blit(main, result, bake, (int)compose);
                var active = RenderTexture.active;
                RenderTexture.active = result;
                var texture = Temp(new Texture2D(size, size, TextureFormat.RGBA32, true, linear) { name = source.name + property, wrapMode = main.wrapMode });
                texture.ReadPixels(new Rect(0, 0, size, size), 0, 0);
                texture.Apply();
                RenderTexture.active = active;
                var material = Temp(new Material(source) { name = source.name });
                material.SetTexture(property, texture);
                foreach (var smr in group.Select(u => u.smr).Distinct()) smr.sharedMaterials = smr.sharedMaterials.Select(m => m == source ? material : m).ToArray();
            }
        }

        private static bool IsCloth(Material m) =>
            m && m.name != Hidden && m.HasProperty("_UseBumpMap") && m.GetFloat("_UseBumpMap") > 0 && m.GetTexture("_BumpMap") && m.GetTexture("_MainTex")
            && m.GetTextureScale("_MainTex") == Vector2.one && m.GetTextureOffset("_MainTex") == Vector2.zero && m.GetTextureScale("_BumpMap") == Vector2.one
            && !Regex.IsMatch(m.name, "skin|body|face|hair|eye|nail|肌|体|顔|髪|目|爪", RegexOptions.IgnoreCase);
    }
}
#endif
