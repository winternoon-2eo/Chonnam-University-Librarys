/** @type {import('next').NextConfig} */
const nextConfig = {
  reactStrictMode: true,
  // 의미 검색 모델(onnxruntime 네이티브 모듈)은 번들하지 않고 서버에서 그대로 불러옴
  experimental: {
    serverComponentsExternalPackages: ['@huggingface/transformers', 'onnxruntime-node', 'sharp'],
    // Vercel 함수 용량 한도(250MB) 대응: 리눅스 x64에서 쓰지 않는 파일은 배포 묶음에서 뺌
    // (onnxruntime-node는 모든 OS용 실행 파일을 함께 담고 있음, onnxruntime-web은 브라우저용)
    outputFileTracingExcludes: {
      '*': [
        'node_modules/onnxruntime-node/bin/napi-v3/darwin/**',
        'node_modules/onnxruntime-node/bin/napi-v3/win32/**',
        'node_modules/onnxruntime-node/bin/napi-v3/linux/arm64/**',
        'node_modules/onnxruntime-web/**',
        'node_modules/@huggingface/transformers/dist/*.wasm',
        'node_modules/@huggingface/transformers/dist/*.map',
        'node_modules/@huggingface/transformers/dist/transformers.web*',
        '**/.cache/**',
      ],
    },
  },
  images: {
    remotePatterns: [
      {
        protocol: 'https',
        hostname: 'image.aladin.co.kr',
      },
      {
        protocol: 'http',
        hostname: 'image.aladin.co.kr',
      },
      {
        protocol: 'https',
        hostname: 'lib.jnu.ac.kr',
      },
      {
        protocol: 'http',
        hostname: 'lib.jnu.ac.kr',
      }
    ],
  },
};

export default nextConfig;
