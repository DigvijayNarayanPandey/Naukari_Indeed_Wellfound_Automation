import axios from 'axios';
import config from './config.js';

const nvidiaKey = config.nvidiaKey;
if (!nvidiaKey) {
  throw new Error('NVIDIA_KEY is missing in .env');
}

const invokeUrl = "https://integrate.api.nvidia.com/v1/chat/completions";
const stream = true;

const headers = {
  "Authorization": `Bearer ${nvidiaKey}`,
  "Accept": stream ? "text/event-stream" : "application/json"
};

async function main() {
  const payload = {
    model: config.nvidiaModel || "z-ai/glm-5.3-flash",
    max_tokens: 1024,
    stream: stream,
    temperature: 0.5,
    top_p: 1,
    messages: [
      { role: "system", content: "You are a helpful assistant." },
      { role: "user", content: "Which number is larger, 9.11 or 9.8?" }
    ]
  };

  const response = await axios.post(invokeUrl, payload, {
    headers: headers,
    responseType: stream ? 'stream' : 'json'
  });

  if (stream) {
    response.data.on('data', (chunk) => {
      console.log(chunk.toString());
    });
  } else {
    console.log(JSON.stringify(response.data));
  }
}

main().catch(error => {
  if (error.response) {
    console.error(`HTTP ${error.response.status}`);
    if (error.response.data?.on) {
      error.response.data.on('data', (chunk) => console.error(chunk.toString()));
    } else {
      console.error(error.response.data);
    }
  } else {
    console.error(error);
  }
});