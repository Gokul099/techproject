# Deploy the NextGen Project on AWS EC2

## Purpose

This document explains how to deploy the NextGen application to an AWS EC2 Ubuntu server.

The application includes:

- A React and Vite frontend
- A Python and FastAPI backend
- WebSocket live voice support
- Gemini and optional Groq AI providers
- Document upload and RAG features

## Prerequisites

Before deployment, you need:

- An AWS account
- A Gemini API key
- An optional Groq API key
- A downloaded EC2 SSH key pair
- Internet access

The optional Groq API key provides a fallback text-chat provider.

## Architecture

```text
Browser
   |
   | HTTP/HTTPS and WebSocket
   v
Nginx port 80/443
   |
   v
FastAPI and Uvicorn port 3000
   |
   v
React production files in dist/
```

## 1. Create the EC2 Instance

1. Sign in to AWS.
2. Open **EC2**.
3. Select **Instances**.
4. Click **Launch instances**.
5. Configure the instance:
   - Name: `nextgen-server`
   - OS: Ubuntu Server 24.04 LTS
   - Instance type: `t3.small`
   - Storage: at least 20 GB

### Create a Key Pair

1. Click **Create new key pair**.
2. Enter `nextgen-key`.
3. Select **RSA**.
4. Select `.pem`.
5. Download and safely store the private key.

Do not share or commit the private key.

### Configure the Security Group

Add these inbound rules:

| Type | Port | Source |
|---|---:|---|
| SSH | 22 | My IP |
| HTTP | 80 | Anywhere |
| HTTPS | 443 | Anywhere |

The SSH rule should not allow access from the entire internet.

### Launch and Find the Server

1. Launch the instance.
2. Open **EC2 > Instances**.
3. Select the instance.
4. Copy the **Public IPv4 address**.

## 2. Connect to the EC2 Server

### Windows PowerShell

```powershell
cd "$HOME\Downloads"

icacls nextgen-key.pem /inheritance:r
icacls nextgen-key.pem /grant:r "$($env:USERNAME):(R)"

ssh -i "$HOME\Downloads\nextgen-key.pem" ubuntu@YOUR_EC2_PUBLIC_IP
```

### macOS or Linux

```bash
cd ~/Downloads
chmod 400 nextgen-key.pem
ssh -i nextgen-key.pem ubuntu@YOUR_EC2_PUBLIC_IP
```

Replace `YOUR_EC2_PUBLIC_IP` with the EC2 Public IPv4 address.

Enter `yes` if SSH asks whether to trust the server.

## 3. Install Server Software

Run this on the EC2 server:

```bash
sudo apt update
sudo apt install -y git python3 python3-venv nginx
```

Install Node.js 22:

```bash
curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
sudo apt install -y nodejs
```

Verify the installations:

```bash
python3 --version
node --version
npm --version
git --version
nginx -v
```

## 4. Download the Project

```bash
cd /home/ubuntu
git clone https://github.com/Gokul099/techproject.git
cd techproject
```

Verify the project directory:

```bash
ls
```

## 5. Install Python Dependencies

Create a virtual environment:

```bash
python3 -m venv .venv
source .venv/bin/activate
```

Install the dependencies:

```bash
pip install --upgrade pip
pip install -r requirements.txt
```

## 6. Build the Frontend

Install the Node.js dependencies:

```bash
npm ci
```

Create the production frontend:

```bash
npm run build
```

Verify that the build was created:

```bash
ls dist
```

## 7. Configure Environment Variables

Create the environment file:

```bash
nano .env
```

Add the configuration:

```env
PORT=3000
GEMINI_API_KEY=replace-with-your-real-gemini-api-key
GROQ_API_KEY=replace-with-your-real-groq-api-key
MAX_UPLOAD_MB=20

GEMINI_CHAT_MODEL=gemini-2.5-flash
GEMINI_LIVE_MODEL=gemini-2.5-flash-native-audio-preview
GEMINI_EMBED_MODEL=gemini-embedding-2

GROQ_CHAT_MODEL=llama-3.3-70b-versatile
GROQ_CHAT_MODELS=llama-3.3-70b-versatile,llama-3.1-8b-instant
```

Save the file in `nano`:

1. Press `Ctrl + O`.
2. Press `Enter`.
3. Press `Ctrl + X`.

Restrict access to the environment file:

```bash
chmod 600 .env
```

Do not commit real API keys to GitHub.

## 8. Test the Application

Run the application manually:

```bash
source .venv/bin/activate
python server.py
```

Open a second SSH connection and test it:

```bash
curl http://127.0.0.1:3000/api/health
```

A successful response should contain:

```json
{"status":"ok"}
```

Stop the manual server with `Ctrl + C`.

## 9. Create a systemd Service

The systemd service keeps the application running after it crashes or after the server reboots.

Create the service file:

```bash
sudo nano /etc/systemd/system/techproject.service
```

Paste this configuration:

```ini
[Unit]
Description=NextGen Tech Project
After=network.target

[Service]
Type=simple
User=ubuntu
WorkingDirectory=/home/ubuntu/techproject
Environment=PATH=/home/ubuntu/techproject/.venv/bin
ExecStart=/home/ubuntu/techproject/.venv/bin/python server.py
Restart=always
RestartSec=5

[Install]
WantedBy=multi-user.target
```

Save and close the file.

Enable and start the service:

```bash
sudo systemctl daemon-reload
sudo systemctl enable techproject
sudo systemctl start techproject
```

Check its status:

```bash
sudo systemctl status techproject
```

View recent logs:

```bash
sudo journalctl -u techproject -n 100
```

## 10. Configure Nginx

Create the Nginx configuration:

```bash
sudo nano /etc/nginx/sites-available/techproject
```

Paste:

```nginx
server {
    listen 80;
    listen [::]:80;
    server_name _;

    client_max_body_size 25m;

    location / {
        proxy_pass http://127.0.0.1:3000;
        proxy_http_version 1.1;

        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;

        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection "upgrade";

        proxy_read_timeout 3600;
        proxy_send_timeout 3600;
    }
}
```

Enable the site:

```bash
sudo rm -f /etc/nginx/sites-enabled/default
sudo ln -s /etc/nginx/sites-available/techproject /etc/nginx/sites-enabled/techproject
```

Validate and restart Nginx:

```bash
sudo nginx -t
sudo systemctl restart nginx
sudo systemctl enable nginx
```

Open the application:

```text
http://YOUR_EC2_PUBLIC_IP
```

## 11. Verify the Deployment

Test these features:

- Homepage loading
- `/api/health`
- Text chat
- PDF or DOCX upload
- Document questions
- Live voice mode

Health check:

```bash
curl http://127.0.0.1:3000/api/health
```

Service status:

```bash
sudo systemctl status techproject
sudo systemctl status nginx
```

## 12. Enable HTTPS

The browser normally requires HTTPS for microphone access.

### Option A: AWS Load Balancer

Recommended for production:

1. Register or use a domain name.
2. Create an Application Load Balancer.
3. Create an HTTPS listener.
4. Request a certificate in AWS Certificate Manager.
5. Point the domain to the load balancer.

### Option B: Certbot on EC2

First point a domain to the EC2 Public IPv4 address.

Install Certbot:

```bash
sudo apt install -y certbot python3-certbot-nginx
sudo certbot --nginx -d your-domain.example
```

Replace `your-domain.example` with the actual domain.

Ensure port `443` is open in the EC2 security group.

## 13. Persistent Data

Uploaded documents are stored in:

```text
/home/ubuntu/techproject/.voxmind_data/
```

Terminating or replacing the EC2 instance can remove this data.

Create a backup:

```bash
cd /home/ubuntu/techproject
tar -czf ~/techproject-data-backup.tar.gz .voxmind_data
```

For production, use:

- An EBS volume
- Regular backups
- A managed object store such as S3

Do not publicly expose the `.voxmind_data` directory.

## 14. Deploy Future Updates

After uploading a new commit to GitHub:

```bash
cd /home/ubuntu/techproject
git pull

source .venv/bin/activate
pip install -r requirements.txt

npm ci
npm run build

sudo systemctl restart techproject
sudo systemctl restart nginx
```

Check the result:

```bash
sudo systemctl status techproject
curl http://127.0.0.1:3000/api/health
```

## 15. Troubleshooting

### The Website Does Not Open

Check Nginx:

```bash
sudo systemctl status nginx
sudo nginx -t
```

Check the application:

```bash
sudo systemctl status techproject
sudo journalctl -u techproject -n 100
```

### The API Health Check Fails

Test the application directly:

```bash
curl http://127.0.0.1:3000/api/health
```

Confirm that `.env` exists and contains the API keys.

### The Application Stops After Reboot

Re-enable the services:

```bash
sudo systemctl enable techproject
sudo systemctl enable nginx
sudo reboot
```

Wait for the server to restart, then reconnect.

### Browser Microphone Access Does Not Work

Configure HTTPS. Browser microphone access usually requires a secure HTTPS origin.

## 16. Deployment Checklist

- EC2 instance is running.
- SSH key is protected.
- Ports `22`, `80`, and optionally `443` are allowed.
- Python virtual environment is installed.
- Node.js dependencies are installed.
- Frontend build is present in `dist/`.
- `.env` contains valid API keys.
- systemd service is enabled.
- Nginx is enabled.
- Health endpoint returns `status: ok`.
- HTTPS is configured for production.
- Uploaded document storage is backed up.
