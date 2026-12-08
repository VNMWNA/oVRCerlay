Shader "Hidden/OVRCerlay/Bake" {
  Properties { _MainTex ("", 2D) = "white" {} _Bump ("", 2D) = "bump" {} _Drawn ("", 2D) = "black" {} _BumpScale ("", Float) = 1 _Strength ("", Float) = 1 _Channel ("", Float) = 1 }
  CGINCLUDE
  #include "UnityCG.cginc"
  sampler2D _MainTex, _Bump, _Drawn; float4 _MainTex_TexelSize, _Bump_TexelSize; float _BumpScale, _Strength, _Channel;
  struct v2f { float4 pos : SV_POSITION; float2 uv : TEXCOORD0; float3 n : TEXCOORD1; float4 t : TEXCOORD2; float4 c : TEXCOORD3; };
  v2f vertUV(float4 v : POSITION, float3 n : NORMAL, float4 t : TANGENT, float2 uv : TEXCOORD0, float4 c : COLOR) {
    v2f o; o.uv = uv; o.pos = float4(uv * 2 - 1, 0.5, 1);
    #if UNITY_UV_STARTS_AT_TOP
    o.pos.y = -o.pos.y;
    #endif
    o.n = n; o.t = t; o.c = c; return o; }
  float2 slope(float2 uv, float lod) { return UnpackNormal(tex2Dlod(_Bump, float4(uv, 0, lod))).xy; }
  // 凹凸の山で正、谷で負
  float ridge(float2 uv, float lod) {
    float2 d = _Bump_TexelSize.xy * exp2(lod) * 1.5;
    return (slope(uv + float2(d.x, 0), lod).x - slope(uv - float2(d.x, 0), lod).x) + (slope(uv + float2(0, d.y), lod).y - slope(uv - float2(0, d.y), lod).y); }
  float4 shade(v2f i) : SV_Target {
    float3 n = normalize(i.n), t = normalize(i.t.xyz), b = cross(n, t) * i.t.w;
    float2 s = slope(i.uv, 1) * _BumpScale * 1.4;
    float3 w = normalize(t * s.x + b * s.y + n);
    float3 L = normalize(float3(0.45, 0.75, 0.8));
    float fold = dot(w, L) - dot(n, L);
    float form = dot(n, L) * 0.5 + 0.5;
    float cavity = (ridge(i.uv, 2) + ridge(i.uv, 4)) * _BumpScale;
    float v = lerp(0.72, 1.12, smoothstep(0.1, 0.95, form)) * (1 + (fold * 1.1 + clamp(cavity * 0.5, -0.35, 0.35)) * _Strength);
    return float4(clamp(v, 0.35, 1.9).xxx, 1); }
  float4 dilate(v2f_img i) : SV_Target {
    float4 c = tex2D(_MainTex, i.uv); if (c.a > 0) return c; float4 sum = 0;
    for (int x = -1; x <= 1; x++) for (int y = -1; y <= 1; y++) { float4 k = tex2D(_MainTex, i.uv + float2(x, y) * _MainTex_TexelSize.xy); sum += float4(k.rgb, 1) * step(0.5, k.a); }
    return sum.a > 0 ? float4(sum.rgb / sum.a, 1) : 0; }
  float4 compose(v2f_img i) : SV_Target { float4 c = tex2D(_MainTex, i.uv); float4 s = tex2D(_Drawn, i.uv); return float4(saturate(c.rgb * (s.a > 0.5 ? s.r : 1)), c.a); }
  // lilToon の _OutlineVertexR2Width: 1 なら R、2 なら A が太さ
  float4 width(v2f i) : SV_Target { return float4((_Channel > 1.5 ? i.c.a : i.c.r).xxx, 1); }
  float4 composeWidth(v2f_img i) : SV_Target { float4 s = tex2D(_Drawn, i.uv); return float4((tex2D(_MainTex, i.uv).r * (s.a > 0.5 ? s.r : 1)).xxx, 1); }
  ENDCG
  SubShader { Cull Off ZWrite Off ZTest Always
    Pass { CGPROGRAM
      #pragma vertex vertUV
      #pragma fragment shade
      #pragma target 3.5
      ENDCG }
    Pass { CGPROGRAM
      #pragma vertex vert_img
      #pragma fragment dilate
      ENDCG }
    Pass { CGPROGRAM
      #pragma vertex vert_img
      #pragma fragment compose
      ENDCG }
    Pass { CGPROGRAM
      #pragma vertex vertUV
      #pragma fragment width
      ENDCG }
    Pass { CGPROGRAM
      #pragma vertex vert_img
      #pragma fragment composeWidth
      ENDCG } }
}
