#if OVR_SDK && OVR_NDMF && OVR_LILTOON && OVR_VRM
using System.Linq;
using System.Text.RegularExpressions;
using UnityEditor.SceneManagement;
using UnityEngine;
using VRC.SDK3.Avatars.Components;

namespace OVRCerlay
{
    /// <summary>表情を選びやすいよう、顔の小さな画像を作る。開いているシーンには何も残さない</summary>
    internal static class ExpressionThumbnails
    {
        private const int Size = 256;

        public static void Render(VRCAvatarDescriptor avatar, FaceInfo face)
        {
            if (!face.Mesh || face.Expressions.Count == 0) return;
            var scene = EditorSceneManager.NewPreviewScene();
            var target = new RenderTexture(Size, Size, 24, RenderTextureFormat.ARGB32, RenderTextureReadWrite.sRGB) { antiAliasing = 4 };
            var baked = new Mesh();
            var active = RenderTexture.active;
            try
            {
                GameObject Add(GameObject o) { EditorSceneManager.MoveGameObjectToScene(o, scene); return o; }
                var index = avatar.GetComponentsInChildren<SkinnedMeshRenderer>(true).ToList().IndexOf(face.Mesh);
                var copy = Add(Object.Instantiate(avatar.gameObject));
                copy.SetActive(true);
                copy.transform.SetPositionAndRotation(Vector3.zero, Quaternion.identity);
                var smr = copy.GetComponentsInChildren<SkinnedMeshRenderer>(true)[index];
                var names = Enumerable.Range(0, smr.sharedMesh.blendShapeCount).Select(smr.sharedMesh.GetBlendShapeName).ToArray();

                // 眼鏡や被り物で表情が隠れないよう、顔と髪だけを写す
                foreach (var r in copy.GetComponentsInChildren<Renderer>()) r.enabled = Regex.IsMatch(r.name, "hair|ear|髪|耳", RegexOptions.IgnoreCase) && !Regex.IsMatch(r.name, "earring|wear", RegexOptions.IgnoreCase);
                // 続けて撮ると SkinnedMeshRenderer の変形は更新されないので、毎回メッシュに焼く
                smr.enabled = false;
                var still = Add(new GameObject("face"));
                still.transform.SetPositionAndRotation(smr.transform.position, smr.transform.rotation);
                still.transform.localScale = smr.transform.lossyScale;
                still.AddComponent<MeshRenderer>().sharedMaterials = smr.sharedMaterials;
                var filter = still.AddComponent<MeshFilter>();

                var light = Add(new GameObject("light")).AddComponent<Light>();
                light.type = LightType.Directional;
                light.transform.rotation = Quaternion.Euler(20, 170, 0);

                var view = avatar.ViewPosition;
                var head = copy.TryGetComponent<Animator>(out var animator) && animator.isHuman ? animator.GetBoneTransform(HumanBodyBones.Head) : null;
                var camera = Add(new GameObject("camera")).AddComponent<Camera>();
                camera.scene = scene;
                camera.clearFlags = CameraClearFlags.SolidColor;
                camera.backgroundColor = new Color(0.36f, 0.42f, 0.46f);
                camera.orthographic = true;
                camera.orthographicSize = head ? Mathf.Max(0.03f, (view.y - head.position.y) * 1.9f) : view.y * 0.12f;
                camera.nearClipPlane = 0.01f;
                camera.transform.SetPositionAndRotation(new Vector3(0, view.y, view.z + 2), Quaternion.Euler(0, 180, 0));
                camera.targetTexture = target;

                var rest = names.Select((n, i) => face.Idle.TryGetValue(n, out var w) ? w : smr.GetBlendShapeWeight(i)).ToArray();
                foreach (var e in face.Expressions)
                {
                    for (var i = 0; i < names.Length; i++) smr.SetBlendShapeWeight(i, e.Weights.TryGetValue(names[i], out var w) ? w : rest[i]);
                    smr.BakeMesh(baked, true);
                    filter.sharedMesh = baked;
                    camera.Render();
                    RenderTexture.active = target;
                    e.Thumbnail = new Texture2D(Size, Size, TextureFormat.RGB24, false) { hideFlags = HideFlags.HideAndDontSave };
                    e.Thumbnail.ReadPixels(new Rect(0, 0, Size, Size), 0, 0);
                    e.Thumbnail.Apply();
                }
                camera.targetTexture = null;
            }
            finally
            {
                RenderTexture.active = active;
                EditorSceneManager.ClosePreviewScene(scene);
                target.Release();
                Object.DestroyImmediate(baked);
                Object.DestroyImmediate(target);
            }
        }

        public static void Release(FaceInfo face)
        {
            if (face == null) return;
            foreach (var e in face.Expressions.Where(e => e.Thumbnail)) Object.DestroyImmediate(e.Thumbnail);
        }
    }
}
#endif
