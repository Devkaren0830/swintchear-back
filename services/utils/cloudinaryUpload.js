import cloudinary from "../libs/cloudinary.js";

const uploadImage = async (imageBase64) => {
  try {
    const result = await cloudinary.uploader.upload(imageBase64, {
      folder: "switchear/chat",
      resource_type: "auto",
    });
    return result.secure_url;
  } catch (error) {
    console.error("Error uploading image to Cloudinary:", error.message);
    throw error;
  }
};

const uploadImages = async (images) => {
  if (!Array.isArray(images) || images.length === 0) return null;

  const uploadPromises = images.map(async (image) => {
    if (typeof image === "string" && image.startsWith("http")) {
      return image;
    }
    return uploadImage(image);
  });

  return Promise.all(uploadPromises);
};

const uploadAudio = async (audioBase64) => {
  try {
    const result = await cloudinary.uploader.upload(audioBase64, {
      folder: "switchear/chat",
      resource_type: "video",
    });
    return result.secure_url;
  } catch (error) {
    console.error("Error uploading audio to Cloudinary:", error.message);
    throw error;
  }
};

const uploadFile = async (fileBase64, fileName) => {
  try {
    const result = await cloudinary.uploader.upload(fileBase64, {
      folder: "switchear/chat/files",
      resource_type: "auto",
      public_id: `${Date.now()}_${fileName}`,
    });
    return result.secure_url;
  } catch (error) {
    console.error("Error uploading file to Cloudinary:", error.message);
    throw error;
  }
};

export { uploadImage, uploadImages, uploadAudio, uploadFile };
